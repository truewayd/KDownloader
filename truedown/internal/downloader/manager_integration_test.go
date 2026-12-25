package downloader

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestManagerAria2Lifecycle(t *testing.T) {
	if os.Getenv("TRUEDOWN_INTEGRATION") == "" {
		t.Skip("set TRUEDOWN_INTEGRATION=1 to run the aria2 integration test")
	}
	aria2Path, err := integrationAria2Path()
	if err != nil {
		t.Skipf("aria2 executable unavailable: %v", err)
	}

	sourceDir := t.TempDir()
	payload := []byte(strings.Repeat("TrueDown integration payload\n", 4096))
	if err := os.WriteFile(filepath.Join(sourceDir, "payload.bin"), payload, 0644); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.FileServer(http.Dir(sourceDir)))
	defer server.Close()

	stateDir := t.TempDir()
	m, err := NewManagerWithConfig(aria2Path, filepath.Join(stateDir, "downloads"), filepath.Join(stateDir, "records.db"), integrationManagerConfig())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.SetRuntimeSettings(RuntimeSettings{
		ConcurrentDownloads:    2,
		GlobalDownloadLimitBps: 32 * 1024,
	}); err != nil {
		t.Fatalf("persist aria2 global settings before startup: %v", err)
	}
	if err := m.Start(); err != nil {
		m.Stop()
		t.Fatal(err)
	}
	defer m.Stop()
	requireAriaGlobalOption(t, m, "max-concurrent-downloads", "2")
	requireAriaGlobalOption(t, m, "max-overall-download-limit", "32768")
	if _, err := m.SetRuntimeSettings(RuntimeSettings{
		ConcurrentDownloads:    2,
		GlobalDownloadLimitBps: 64 * 1024,
	}); err != nil {
		t.Fatalf("apply aria2 global settings: %v", err)
	}
	requireAriaGlobalOption(t, m, "max-overall-download-limit", "65536")

	link := server.URL + "/payload.bin"
	task, duplicate, err := m.AddTask(link, "payload.bin", "", nil, "", 0, Aria2Opts{MaxSpeedBps: 32768})
	if err != nil || duplicate {
		t.Fatalf("first AddTask: task=%v duplicate=%v err=%v", task, duplicate, err)
	}
	same, duplicate, err := m.AddTask(link, "payload.bin", "", map[string]string{}, "", 0, Aria2Opts{MaxSpeedBps: 32768})
	if err != nil || !duplicate || same.ID != task.ID {
		t.Fatalf("duplicate AddTask: task=%v duplicate=%v err=%v", same, duplicate, err)
	}

	waitForStatus(t, m, task.ID, 8*time.Second, StatusDownloading)
	if err := m.PauseTask(task.ID); err != nil {
		t.Fatal(err)
	}
	waitForStatus(t, m, task.ID, 4*time.Second, StatusPaused)
	if err := m.ResumeTask(task.ID); err != nil {
		t.Fatal(err)
	}
	waitForStatus(t, m, task.ID, 20*time.Second, StatusDone)

	same, duplicate, err = m.AddTask(link, "payload.bin", "", nil, "", 0, Aria2Opts{MaxSpeedBps: 32768})
	if err != nil || !duplicate || same.ID != task.ID {
		t.Fatalf("completed duplicate AddTask: task=%v duplicate=%v err=%v", same, duplicate, err)
	}
	waitForStatus(t, m, task.ID, 8*time.Second, StatusDone)
	if count := m.ClearDone(); count != 1 {
		t.Fatalf("ClearDone()=%d, want 1", count)
	}
	if tasks := m.ListTasks(); len(tasks) != 0 {
		t.Fatalf("tasks remained after ClearDone: %v", tasks)
	}

	partial, duplicate, err := m.AddTask(link, "partial.bin", "", nil, "", 0, Aria2Opts{MaxSpeedBps: 16384})
	if err != nil || duplicate {
		t.Fatalf("partial AddTask: task=%v duplicate=%v err=%v", partial, duplicate, err)
	}
	waitForStatus(t, m, partial.ID, 8*time.Second, StatusDownloading)
	partialPath := filepath.Join(partial.Folder, partial.OutputName)
	if result := m.RemoveTasks([]int64{partial.ID}); len(result.Succeeded) != 1 || len(result.Failed) != 0 {
		t.Fatalf("RemoveTasks: %+v", result)
	}
	for _, path := range []string{partialPath, partialPath + ".aria2"} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("removed partial file %q remains: %v", path, err)
		}
	}
}

func TestCancelRetriedHTTPWithStableAria2(t *testing.T) {
	if os.Getenv("TRUEDOWN_INTEGRATION") == "" || integrationManagerConfig().Aria2Next {
		t.Skip("requires stable aria2 integration")
	}
	engine, err := integrationAria2Path()
	if err != nil {
		t.Fatal(err)
	}
	for _, phase := range []string{"active", "failed"} {
		t.Run(phase, func(t *testing.T) {
			var retry atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if phase == "active" && retry.Load() {
					http.ServeContent(w, r, "retry.bin", time.Time{}, bytes.NewReader(make([]byte, 8388608)))
					return
				}
				w.Header().Set("Content-Length", "8388608")
				w.Write(make([]byte, 128*1024))
			}))
			defer server.Close()
			root := t.TempDir()
			m, err := NewManager(engine, filepath.Join(root, "downloads"), filepath.Join(root, "records.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer m.Stop()
			if err = m.Start(); err != nil {
				t.Fatal(err)
			}
			task, _, err := m.AddTask(server.URL+"/retry.bin", "retry.bin", "", nil, "", 0, Aria2Opts{MaxTries: 1, Connections: 1, MaxSpeedBps: 512 * 1024})
			if err != nil {
				t.Fatal(err)
			}
			waitForStatus(t, m, task.ID, 10*time.Second, StatusError)
			retry.Store(true)
			if err = m.RequeueTask(task.ID); err != nil {
				t.Fatal(err)
			}
			want := StatusError
			if phase == "active" {
				want = StatusDownloading
			}
			waitForStatus(t, m, task.ID, 10*time.Second, want)
			path := filepath.Join(task.Folder, task.OutputName)
			if _, err := os.Stat(path + ".aria2"); err != nil {
				t.Fatal(err)
			}
			if result := m.RemoveTasks([]int64{task.ID}); len(result.Succeeded) != 1 {
				t.Fatalf("cancel: %+v", result)
			}
			for _, suffix := range []string{"", ".aria2"} {
				if _, err := os.Lstat(path + suffix); !os.IsNotExist(err) {
					t.Errorf("residual %s: %v", path+suffix, err)
				}
			}
		})
	}
}

func TestManagerDetectsUnexpectedAria2ExitForRecovery(t *testing.T) {
	if os.Getenv("TRUEDOWN_INTEGRATION") == "" {
		t.Skip("set TRUEDOWN_INTEGRATION=1 to run the aria2 integration test")
	}
	aria2Path, err := integrationAria2Path()
	if err != nil {
		t.Skipf("aria2 executable unavailable: %v", err)
	}

	sourceDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(sourceDir, "payload.bin"), []byte(strings.Repeat("recovery\n", 128*1024)), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.FileServer(http.Dir(sourceDir)))
	defer server.Close()
	exits := make(chan error, 1)
	stateDir := t.TempDir()
	config := integrationManagerConfig()
	config.EngineExit = func(_ *Manager, exitErr error) { exits <- exitErr }
	manager, err := NewManagerWithConfig(
		aria2Path,
		filepath.Join(stateDir, "downloads"),
		filepath.Join(stateDir, "records.db"),
		config,
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Start(); err != nil {
		manager.Stop()
		t.Fatal(err)
	}
	defer manager.Stop()
	task, _, err := manager.AddTask(server.URL+"/payload.bin", "payload.bin", "", nil, "", 0, Aria2Opts{MaxSpeedBps: 16 * 1024})
	if err != nil {
		t.Fatal(err)
	}
	waitForStatus(t, manager, task.ID, 8*time.Second, StatusDownloading)
	if manager.cmd == nil || manager.cmd.Process == nil {
		t.Fatal("managed aria2 process is unavailable")
	}
	if err := manager.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exits:
	case <-time.After(10 * time.Second):
		t.Fatal("manager did not report the terminated aria2 process")
	}
	waitForStatus(t, manager, task.ID, 5*time.Second, StatusQueued)
	recovering, _ := manager.GetTask(task.ID)
	if recovering.Error != "" || !strings.Contains(recovering.Progress, "recovering") {
		t.Fatalf("task after unexpected engine exit=%+v", recovering)
	}
}

func integrationAria2Path() (string, error) {
	if path := os.Getenv("TRUEDOWN_ARIA2_PATH"); path != "" {
		return filepath.Abs(path)
	}
	if runtime.GOOS != "windows" {
		return exec.LookPath("aria2c")
	}
	return filepath.Abs(filepath.Join("..", "..", "aria2", "aria2c.exe"))
}

func requireAriaGlobalOption(t *testing.T, m *Manager, name, want string) {
	t.Helper()
	client, ok := m.rpc.(*ariaClient)
	if !ok {
		t.Fatalf("aria2 client has type %T", m.rpc)
	}
	var options map[string]string
	if err := client.call("aria2.getGlobalOption", nil, &options); err != nil {
		t.Fatalf("read aria2 global options: %v", err)
	}
	if got := options[name]; got != want {
		t.Fatalf("aria2 global option %s=%q, want %q", name, got, want)
	}
}

func waitForStatus(t *testing.T, m *Manager, id int64, timeout time.Duration, want Status) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var last *Task
	for time.Now().Before(deadline) {
		last, _ = m.GetTask(id)
		if last != nil && last.Status == want {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("task %d did not reach %s; last=%+v", id, want, last)
}
