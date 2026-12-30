//go:build windows

package systemupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestInstallerRetriesOnlyBeforeStaging(t *testing.T) {
	data, files := makeInstallerFixture(t, 2)
	cache := filepath.Join(t.TempDir(), "downloads with spaces")
	if err := os.Mkdir(cache, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(cache, ".download-1234.tmp")
	if err := os.WriteFile(path, data, 0700); err != nil {
		t.Fatal(err)
	}
	manifest := updateManifest{Files: files}
	manifest.Asset.Size, manifest.Asset.SHA256 = int64(len(data)), sha256Hex(data)
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	stage := t.TempDir()
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	released := make(chan error, 1)
	time.AfterFunc(250*time.Millisecond, func() { released <- windows.CloseHandle(handle) })
	err = extractInstaller(context.Background(), path, stage, manifest)
	if closeErr := <-released; closeErr != nil || err != nil {
		t.Fatalf("staging after lock: %v, close: %v", err, closeErr)
	}

	t.Setenv("TRUEDOWN_TEST_PARTIAL_STAGE", "1")
	stage = t.TempDir()
	wrong := manifest
	wrong.Asset.Size++
	if err := extractInstaller(context.Background(), path, stage, wrong); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatal("installer started with the wrong identity", err)
	}
	if err := extractInstaller(context.Background(), path, stage, manifest); err == nil || !strings.Contains(err.Error(), "exit status 5") {
		t.Fatal("failed installer exit ignored", err)
	}
	attempts, err := os.ReadFile(filepath.Join(stage, "attempts"))
	if err != nil || string(attempts) != "x" {
		t.Fatalf("partial extraction ran %d times: %v", len(attempts), err)
	}
}

func TestNativeStartWaitsForLockedExecutableAndRechecksIdentity(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	file := nativeFile{Name: "TrueDown.exe", Size: int64(len(data)), SHA256: sha256Hex(data)}
	path := filepath.Join(root, file.Name)
	if err := os.WriteFile(path, data, 0700); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, changed := range []bool{false, true} {
		handle, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		expected := file
		if changed {
			expected.SHA256 = strings.Repeat("a", 64)
		}
		released := make(chan error, 1)
		starts := 0
		cmd, err := startNativeCommand(root, expected, []string{"-test.run=^$"}, func(cmd *exec.Cmd) {
			configureHiddenProcess(cmd)
			starts++
			if starts == 1 {
				time.AfterFunc(250*time.Millisecond, func() { released <- windows.CloseHandle(handle) })
			}
		})
		if closeErr := <-released; closeErr != nil {
			t.Fatal(closeErr)
		}
		if cmd != nil {
			if waitErr := cmd.Wait(); waitErr != nil {
				t.Fatal(waitErr)
			}
		}
		if changed {
			if err == nil || !strings.Contains(err.Error(), "SHA-256") || starts != 1 {
				t.Fatalf("started changed file: %d attempts, %v", starts, err)
			}
		} else if err != nil || starts != 2 {
			t.Fatalf("expected one retry: %d attempts, %v", starts, err)
		}
	}
	attempts := 0
	err = retryNativeAccess(time.Now().Add(time.Second), func() error {
		attempts++
		return windows.ERROR_BAD_EXE_FORMAT
	})
	if !errors.Is(err, windows.ERROR_BAD_EXE_FORMAT) || attempts != 1 {
		t.Fatal("retried a permanent error")
	}
}

func TestNativeHandoffWaitsForMatchingProcess(t *testing.T) {
	created, err := processCreationTime(windows.CurrentProcess())
	if err != nil {
		t.Fatal(err)
	}
	current := nativeExitProcess{PID: uint32(os.Getpid()), Created: created}
	if err := waitForNativeProcess(current, time.Now().Add(20*time.Millisecond)); err == nil ||
		!strings.Contains(err.Error(), "did not exit") {
		t.Fatalf("expected the live process to time out, got %v", err)
	}
	current.Created--
	if err := waitForNativeProcess(current, time.Now()); err != nil {
		t.Fatalf("a reused PID must not block the update: %v", err)
	}
}
