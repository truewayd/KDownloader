package systemupdate

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRunAutomaticStopsWhenContextIsCanceled(t *testing.T) {
	manager := &Manager{currentBuild: 1}
	ctx, cancel := context.WithCancel(context.Background())
	done := manager.RunAutomatic(ctx, nil)
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("automatic update loop did not stop after cancellation")
	}
}

func TestInterruptedCheckDoesNotBecomeSuccessOnRestart(t *testing.T) {
	for _, kind := range []string{"truedown", "next-engine"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			stable := filepath.Join(root, "aria2c.exe")
			if err := os.WriteFile(stable, []byte("stable"), 0700); err != nil {
				t.Fatal(err)
			}
			manager := newTestManager(t, root, stable, Options{})
			if err := manager.begin(kind); err != nil {
				t.Fatal(err)
			}
			enable := true
			if _, err := manager.SetSettings(Settings{AutoUpdateTrueDown: &enable}); err != nil {
				t.Fatal(err)
			}
			if manager.Snapshot().Error != "" {
				t.Fatal("live check incorrectly shows interruption")
			}
			read := func() Snapshot { return newTestManager(t, root, stable, Options{}).Snapshot() }
			before := read()
			if strings.Contains(before.TrueDown.Error, "interrupted") != (kind == "truedown") ||
				strings.Contains(before.Engine.Error, "interrupted") != (kind == "next-engine") {
				t.Fatal("lost interrupted operation", before)
			}
			manager.finish(nil)
			if after := read(); after.Error != "" {
				t.Fatal("success retained interruption", after)
			}
		})
	}
}

func TestAutomaticUpdateRetrySurvivesRestartAndRollback(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Path == "/releases" {
			_ = json.NewEncoder(w).Encode([]githubRelease{{ID: 2, TagName: "truedown-build-2", Assets: []githubAsset{
				{Name: installerAssetName(2), Size: 1024},
				{Name: "truedown-installer-update-2.json", Size: 512},
			}}})
			return
		}
		http.Error(w, "release unavailable", http.StatusNotFound)
	}))
	defer server.Close()
	now := time.Now().UTC()
	path := filepath.Join(t.TempDir(), "updates.json")
	m := &Manager{currentBuild: 1, statePath: path, client: server.Client(),
		trueDownReleasesURL: server.URL, allowInsecureLoopback: true, now: func() time.Time { return now },
		state: persistedState{SchemaVersion: stateSchemaVersion, AutoUpdateTrueDown: true, EnginePreference: EngineStable}}
	if err := m.updateTrueDown(context.Background(), false); err == nil || requests != 1 {
		t.Fatal("expected one failed release check", requests, err)
	}
	reload := func() {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		m.state = persistedState{}
		if err := json.Unmarshal(data, &m.state); err != nil {
			t.Fatal(err)
		}
	}
	reload()
	now = now.Add(time.Minute)
	m.runAutomaticCheck(context.Background())
	if requests != 1 {
		t.Fatal("restart repeated the failed update check")
	}
	// Explicit manual requests remain available during the automatic cooldown.
	if err := m.updateTrueDown(context.Background(), false); err == nil || requests != 2 {
		t.Fatal("manual retry was blocked", requests, err)
	}
	if runtime.GOOS == "windows" {
		now = now.Add(13 * time.Hour)
		m.runAutomaticCheck(context.Background())
		if requests != 3 {
			t.Fatal("automatic retry did not resume after cooldown", requests)
		}
	}
	m.state.PendingUpdate = &pendingAppUpdate{Build: 2}
	if err := m.persistLocked(); err != nil {
		t.Fatal(err)
	}
	if err := clearPendingUpdate(path, 2, "rolled back"); err != nil {
		t.Fatal(err)
	}
	reload()
	if !m.state.AutoUpdateTrueDown || m.state.PendingUpdate != nil || m.state.LastUpdateError != "rolled back" {
		t.Fatal("rollback did not preserve automatic updates and clear the pending build", m.state)
	}
	m.trueDownReleasesURL = server.URL + "/releases"
	if err := m.updateTrueDown(context.Background(), true); err == nil || !strings.Contains(err.Error(), "was rolled back") {
		t.Fatal("automatic check did not block staging the failed build", err)
	}
	m.restart = func() error { requests++; return nil }
	before := requests
	m.state.PendingUpdate = &pendingAppUpdate{Build: 2}
	m.tryAutomaticApply(func() bool { return true })
	if requests != before {
		t.Fatal("automatic restart retried the rolled-back build")
	}
	if err := m.RequestRestart(); err != nil || requests != before+1 {
		t.Fatal("manual restart did not permit retrying the rolled-back build", err)
	}
	m.state.PendingUpdate = &pendingAppUpdate{Build: 3}
	m.tryAutomaticApply(func() bool { return true })
	if requests != before+2 {
		t.Fatal("rollback blocked a newer build")
	}
}

func TestAutomaticApplyHonorsSettingAndIdleState(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		for _, idle := range []bool{false, true} {
			restarts := 0
			manager := &Manager{
				currentBuild: 1,
				state:        persistedState{AutoUpdateTrueDown: enabled, PendingUpdate: &pendingAppUpdate{Build: 2}},
				restart:      func() error { restarts++; return nil },
			}
			manager.tryAutomaticApply(func() bool { return idle })
			want := 0
			if enabled && idle {
				want = 1
			}
			if restarts != want {
				t.Fatalf("enabled=%v idle=%v restarts=%d, want %d", enabled, idle, restarts, want)
			}
			if !enabled {
				if err := manager.RequestRestart(); err != nil || restarts != 1 {
					t.Fatalf("manual restart must remain available: restarts=%d err=%v", restarts, err)
				}
			}
		}
	}
}

func TestAutomaticApplyBackoffBelongsToOneStage(t *testing.T) {
	now := time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)
	m := &Manager{currentBuild: 1, statePath: filepath.Join(t.TempDir(), "truedown.updates.json"),
		updatesDir: t.TempDir(), enginesDir: t.TempDir(),
		now: func() time.Time { return now }, wakeAutomatic: make(chan struct{}, 1),
		state: persistedState{AutoUpdateTrueDown: true, PendingUpdate: &pendingAppUpdate{Build: 2}}}
	idle := func() bool { return true }
	automatic, manual := 0, 0
	m.SetRestartHandler(func(auto bool) error {
		if auto {
			automatic++
			return errors.New("update file is in use")
		}
		manual++
		return nil
	})
	for i, minutes := range []int{1, 2, 4, 8, 15, 15} {
		m.tryAutomaticApply(idle)
		state := m.Snapshot()
		at := now.Add(time.Duration(minutes) * time.Minute)
		if state.TrueDown.RestartRetryAt == nil || !state.TrueDown.RestartRetryAt.Equal(at) ||
			!state.TrueDown.RestartRequired || state.TrueDown.Error == "" || state.Engine.Error != "" || automatic != i+1 {
			t.Fatalf("attempt %d: %+v, restarts=%d", i+1, state, automatic)
		}
		*state.TrueDown.RestartRetryAt = now
		now = at.Add(-time.Second)
		m.tryAutomaticApply(idle)
		if automatic != i+1 {
			t.Fatal("attempt before retry deadline")
		}
		if err := m.RequestRestart(); err != nil || manual != i+1 {
			t.Fatal("automatic schedule blocked explicit restart", err)
		}
		now = at
		m.tryAutomaticApply(func() bool { return false })
		if automatic != i+1 {
			t.Fatal("ignored busy queue")
		}
	}
	m.state.PendingUpdate = &pendingAppUpdate{Build: 3}
	now = now.Add(-time.Minute)
	if m.Snapshot().TrueDown.RestartRetryAt != nil {
		t.Fatal("an old stage delayed the next build")
	}
	m.tryAutomaticApply(idle)
	if automatic != 7 || m.applyRetry.delay != time.Minute {
		t.Fatal("new build did not start a fresh retry schedule")
	}
	for _, enable := range []bool{false, true} {
		state, err := m.SetSettings(Settings{AutoUpdateTrueDown: &enable})
		if err != nil || state.TrueDown.RestartRetryAt != nil {
			t.Fatal("changing the automatic update preference retained a retry", err)
		}
	}
	m.tryAutomaticApply(idle)
	if automatic != 8 {
		t.Fatal("re-enabling automatic updates did not allow an immediate retry")
	}
	if err := m.begin("truedown"); err != nil {
		t.Fatal(err)
	}
	m.finish(nil)
	if status := m.Snapshot().TrueDown; status.RestartRetryAt != nil || status.Error != "" {
		t.Fatal("a successful recheck kept an old failure", status)
	}
	m.tryAutomaticApply(idle)
	now = now.Add(time.Minute)
	m.SetRestartHandler(func(bool) error {
		if err := m.discardPendingUpdate(m.state.PendingUpdate, errors.New("download again")); err != nil {
			t.Fatal(err)
		}
		return errors.New("retired")
	})
	m.tryAutomaticApply(idle)
	if status := m.Snapshot().TrueDown; status.RestartRetryAt != nil || status.Error != "download again" {
		t.Fatal("retired stage scheduled a retry", status)
	}
}

func TestIndependentAutomaticDeadlinesAndBusyRestart(t *testing.T) {
	now := time.Now().UTC()
	checks := 0
	manager := &Manager{currentBuild: 1, now: func() time.Time { return now },
		state: persistedState{AutoUpdateNext: true, NextEngine: &installedEngine{}, NextLastCheckedAt: now.Add(-12*time.Hour + time.Second)}}
	manager.checkNextAutomatically = func(context.Context) {
		checks++
		manager.state.NextLastCheckedAt = now
	}
	manager.checkDueUpdates(context.Background())
	if checks != 0 || checkDue(now, now.Add(-time.Hour)) {
		t.Fatal("restarting triggered an early check")
	}
	now = now.Add(30 * time.Second)
	manager.checkDueUpdates(context.Background())
	manager.checkDueUpdates(context.Background())
	if checks != 1 || !checkDue(now, now.Add(-12*time.Hour)) {
		t.Fatal("restart delayed a due check or caused repeated checks")
	}
	manager.state.PendingUpdate = &pendingAppUpdate{Build: 2}
	manager.busy = "truedown"
	manager.restart = func() error { t.Fatal("overlapping restart"); return nil }
	if err := manager.RequestRestart(); err == nil {
		t.Fatal("manual restart overlapped a staging operation")
	}
}

func TestMissingStagePreservesSettingsAndOffersNewDownload(t *testing.T) {
	for _, scenario := range []string{"missing", "foreign", "write-failure", "startup"} {
		t.Run(scenario, func(t *testing.T) {
			tx, _ := nativeFixture(t)
			pending := &pendingAppUpdate{Build: tx.Build, File: filepath.Base(tx.Stage), SHA256: strings.Repeat("a", 64)}
			for _, file := range tx.Files {
				pending.NativeFiles = append(pending.NativeFiles, file.New)
			}
			m := &Manager{currentBuild: 1, statePath: tx.StatePath, updatesDir: filepath.Dir(tx.Stage),
				nativeExecutable: filepath.Join(tx.Directory, "TrueDown.exe"),
				state: persistedState{SchemaVersion: 1, EnginePreference: EngineStable, AutoUpdateNext: true,
					NextUpdateError: "unrelated", PendingUpdate: pending}}
			if err := m.persistLocked(); err != nil {
				t.Fatal(err)
			}
			if scenario == "missing" || scenario == "startup" {
				removeNativeStage(tx.Stage)
			} else {
				if err := os.Remove(filepath.Join(tx.Stage, nativeNames[0])); err != nil {
					t.Fatal(err)
				}
				if scenario == "foreign" {
					if err := os.WriteFile(filepath.Join(tx.Stage, "other.txt"), []byte("preserve"), 0600); err != nil {
						t.Fatal(err)
					}
				} else {
					m.statePath = t.TempDir()
				}
			}
			if scenario == "startup" {
				if err := m.loadState(); err != nil || !m.prunedNativeState {
					t.Fatal("startup retained missing update", err)
				}
			} else if err := m.verifyPendingStage(pending, tx.Stage); err == nil {
				t.Fatal("broken update was accepted")
			}
			if scenario == "write-failure" || scenario == "foreign" {
				if _, err := os.Stat(filepath.Join(tx.Stage, nativeNames[1])); err != nil {
					t.Fatal("stage contents were removed", err)
				}
			}
			if scenario == "write-failure" {
				if !m.HasPendingUpdate() {
					t.Fatal("failed write changed the live stage")
				}
				return
			}
			state := m.Snapshot()
			if state.TrueDown.RestartRequired || state.TrueDown.Error == "" || state.TrueDown.AutoUpdate ||
				state.Engine.Error != "unrelated" || !state.Engine.AutoUpdate {
				t.Fatalf("missing stage damaged preferences or kept a stale restart: %+v", state)
			}
		})
	}
}

func TestFailedUpdatePreferencesPreservePublishedState(t *testing.T) {
	manager := &Manager{
		statePath: t.TempDir(), // A directory cannot be replaced by a settings file.
		state: persistedState{
			AutoUpdateTrueDown: true, EnginePreference: EngineStable,
			NextEngine: &installedEngine{Version: "2.6.5"}, LastUpdateError: "previous error",
		},
		lastError: "previous error",
	}
	disabled := false
	if _, err := manager.SetSettings(Settings{AutoUpdateTrueDown: &disabled}); err == nil {
		t.Fatal("settings write unexpectedly succeeded")
	}
	if !manager.Snapshot().TrueDown.AutoUpdate {
		t.Fatal("failed settings write changed live automatic-update preference")
	}
	if _, err := manager.SelectEngine(EngineNext); err == nil {
		t.Fatal("engine preference write unexpectedly succeeded")
	}
	snapshot := manager.Snapshot()
	if snapshot.Engine.Preference != EngineStable || snapshot.Error != "previous error" {
		t.Fatalf("failed engine selection changed published state: %+v", snapshot)
	}
}

func TestManualNextInstallPersistsSelection(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows assets are intentionally platform-specific")
	}
	root := t.TempDir()
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	nextBinary := []byte("MZ-next-2.5.6")
	nextDigest := sha256Hex(nextBinary)
	architecture := "x86_64"
	if runtime.GOARCH == "arm64" {
		architecture = "arm64"
	}
	assetName := "aria2-next-2.5.6-windows-" + architecture + ".exe"
	checksumName := "aria2-next-2.5.6-checksums.sha256"
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/release":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v2.5.6", "draft": false, "prerelease": false, "ignored": true,
				"assets": []map[string]any{
					{"name": assetName, "size": len(nextBinary), "browser_download_url": server.URL + "/next.exe"},
					{"name": checksumName, "size": len(nextDigest) + len(assetName) + 3, "browser_download_url": server.URL + "/checksums"},
				},
			})
		case "/next.exe":
			_, _ = w.Write(nextBinary)
		case "/checksums":
			_, _ = w.Write([]byte(nextDigest + "  " + assetName + "\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	manager := newTestManager(t, root, stablePath, Options{
		NextReleaseURL:        server.URL + "/release",
		NextReleaseVersion:    "2.5.6",
		NextReleaseSHA256:     nextDigest,
		AllowInsecureLoopback: true,
		InspectEngine: func(path string) (string, string, error) {
			data, err := os.ReadFile(path)
			if err != nil {
				return "", "", err
			}
			if bytes.Equal(data, nextBinary) {
				return EngineNext, "2.5.6", nil
			}
			return EngineStable, "1.37.0", nil
		},
	})
	if _, err := manager.SelectEngine(EngineNext); err == nil {
		t.Fatal("selecting NEXT before installation unexpectedly succeeded")
	}
	snapshot, err := manager.InstallNext(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Engine.Preference != EngineStable || !snapshot.Engine.NextInstalled || snapshot.Engine.RestartRequired {
		t.Fatalf("unexpected installed engine state: %+v", snapshot.Engine)
	}
	if !snapshot.Engine.AutoUpdate || snapshot.Engine.ManualUpdatesOnly {
		t.Fatal("fresh profiles must enable automatic updates for explicitly installed NEXT")
	}

	selected, err := manager.SelectEngine(EngineNext)
	if err != nil || selected.Engine.Preference != EngineNext || !selected.Engine.RestartRequired {
		t.Fatalf("explicit NEXT selection did not require a restart: snapshot=%+v err=%v", selected.Engine, err)
	}
	preferred, err := manager.PreferredEngine()
	if err != nil || preferred.Kind != EngineNext || preferred.Version != "2.5.6" || preferred.Path == stablePath {
		t.Fatalf("preferred engine=%+v err=%v", preferred, err)
	}
	activated, err := manager.ActivateEngine(preferred)
	if err != nil || activated.Engine.Active != EngineNext || activated.Engine.RestartRequired {
		t.Fatalf("runtime NEXT activation=%+v err=%v", activated.Engine, err)
	}
	reloaded := newTestManager(t, root, stablePath, Options{
		NextReleaseURL:        server.URL + "/release",
		NextReleaseVersion:    "2.5.6",
		NextReleaseSHA256:     nextDigest,
		AllowInsecureLoopback: true,
		InspectEngine:         manager.inspectEngine,
	})
	if reloaded.Snapshot().Engine.Active != EngineNext || reloaded.EnginePath() == stablePath {
		t.Fatalf("reloaded manager did not activate the verified NEXT engine: %+v", reloaded.Snapshot().Engine)
	}
	stable, err := reloaded.SelectEngine(EngineStable)
	if err != nil || stable.Engine.Preference != EngineStable || !stable.Engine.RestartRequired {
		t.Fatalf("stable selection did not persist a restart requirement: snapshot=%+v err=%v", stable.Engine, err)
	}
}

func TestTrueDownUpdateStagesCompleteVerifiedNativeBundle(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("packaged self-updates are Windows-only")
	}
	archive, nativeFiles := makeInstallerFixture(t, 2)
	manifest := updateManifest{SchemaVersion: 3, Product: "TrueDown", Repository: "truewayd/KDownloader", Version: "truedown-build-12", Build: 12,
		ProtocolVersion: 1, Platform: "windows-" + runtime.GOARCH, Files: nativeFiles}
	manifest.Asset.Name = installerAssetName(12)
	manifest.Asset.Size = int64(len(archive))
	manifest.Asset.SHA256 = sha256Hex(archive)
	manifestData, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	checkInstallerStaging(t, 12, manifestData, archive)
}

func TestWindowsReleaseInstallerUpdate(t *testing.T) {
	if os.Getenv("TRUEDOWN_TEST_RELEASE_UPDATE") != "1" {
		t.Skip("runs after creating the Windows release manifest")
	}
	if runtime.GOOS != "windows" || os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("RUNNER_ENVIRONMENT") != "github-hosted" {
		t.Fatal("installer acceptance requires a disposable GitHub-hosted Windows runner")
	}
	root := os.Getenv("GITHUB_WORKSPACE")
	build, err := strconv.ParseInt(os.Getenv("BUILD_NUMBER"), 10, 64)
	if err != nil || build < 2 || !filepath.IsAbs(root) {
		t.Fatal("expected a numbered release in the runner workspace")
	}
	manifest, err := os.ReadFile(filepath.Join(root, fmt.Sprintf("truedown-installer-update-%d.json", build)))
	if err != nil {
		t.Fatal(err)
	}
	archive, err := os.ReadFile(filepath.Join(root, installerAssetName(build)))
	if err != nil {
		t.Fatal(err)
	}
	checkInstallerStaging(t, build, manifest, archive)
}

func checkInstallerStaging(t *testing.T, build int64, manifestData, archive []byte) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "Profile with spaces")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	nativePath := filepath.Join(root, "TrueDown.exe")
	if err := os.WriteFile(nativePath, nativePayload("TrueDown.exe", 1), 0700); err != nil {
		t.Fatal(err)
	}
	archiveDigest := sha256Hex(archive)
	var downloads atomic.Int32
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases":
			_ = json.NewEncoder(w).Encode([]map[string]any{{
				"tag_name": fmt.Sprintf("truedown-build-%d", build), "draft": false, "prerelease": false, "unknown": "accepted",
				"html_url": server.URL + "/release-page", "published_at": "2026-08-20T00:00:00Z",
				"assets": []map[string]any{
					{"name": installerAssetName(build), "size": len(archive), "browser_download_url": server.URL + "/archive"},
					{"name": fmt.Sprintf("truedown-installer-update-%d.json", build), "size": len(manifestData), "browser_download_url": server.URL + "/manifest"},
				},
			}})
		case "/manifest":
			_, _ = w.Write(manifestData)
		case "/archive":
			downloads.Add(1)
			_, _ = w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	manager := newTestManager(t, root, stablePath, Options{
		NativeExecutable:      nativePath,
		CurrentVersion:        fmt.Sprintf("truedown-build-%d", build-1),
		CurrentBuild:          build - 1,
		TrueDownReleasesURL:   server.URL + "/releases",
		AllowInsecureLoopback: true,
	})
	snapshot, err := manager.UpdateTrueDown(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !snapshot.TrueDown.RestartRequired || snapshot.TrueDown.PendingBuild != build || !snapshot.TrueDown.UpdateAvailable {
		t.Fatalf("unexpected staged update state: %+v", snapshot.TrueDown)
	}
	manager.mu.RLock()
	pending := *manager.state.PendingUpdate
	stagedPath, pathErr := manager.pendingUpdatePath(&pending)
	manager.mu.RUnlock()
	if pathErr != nil {
		t.Fatal(pathErr)
	}
	if len(pending.NativeFiles) != len(nativeNames) || pending.SHA256 != archiveDigest {
		t.Fatal("staged bundle is not bound to the verified archive")
	}
	for _, file := range pending.NativeFiles {
		if err := verifyNativeFile(stagedPath, file); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := manager.UpdateTrueDown(context.Background()); err != nil || manager.state.PendingUpdate.File != pending.File || downloads.Load() != 1 {
		t.Fatal("a verified stage was needlessly replaced", err)
	}
	if err := os.Remove(filepath.Join(stagedPath, "truedown-cli.exe")); err != nil {
		t.Fatal(err)
	}
	repaired, err := manager.UpdateTrueDown(context.Background())
	if err != nil || !repaired.TrueDown.RestartRequired || repaired.TrueDown.Error != "" || manager.state.PendingUpdate.File == pending.File || downloads.Load() != 2 {
		t.Fatal("a repeated check did not repair the broken stage", repaired, err)
	}
	if _, err := os.Lstat(stagedPath); !os.IsNotExist(err) {
		t.Fatal("previous stage survived repair", err)
	}
}

func TestStagedTrueDownBuildSuppressesDuplicateInstallerDownload(t *testing.T) {
	for _, test := range []struct {
		name           string
		pending        *pendingAppUpdate
		availableBuild int64
		wantStage      bool
	}{
		{name: "no staged build", availableBuild: 12, wantStage: true},
		{name: "same build", pending: &pendingAppUpdate{Build: 12}, availableBuild: 12, wantStage: false},
		{name: "older available build", pending: &pendingAppUpdate{Build: 13}, availableBuild: 12, wantStage: false},
		{name: "newer available build", pending: &pendingAppUpdate{Build: 12}, availableBuild: 13, wantStage: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := shouldStageTrueDownUpdate(test.pending, test.availableBuild); got != test.wantStage {
				t.Fatalf("shouldStageTrueDownUpdate()=%v, want %v", got, test.wantStage)
			}
		})
	}
}

func TestHealthCheckRejectsOversizedMarker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "health")
	if err := os.WriteFile(path, bytes.Repeat([]byte{'a'}, 513), 0600); err != nil {
		t.Fatal(err)
	}
	if healthTokenMatches(path, strings.Repeat("a", 48)) {
		t.Fatal("oversized health marker was accepted")
	}
}

func TestInvalidUpdateStateFallsBackWithoutBlockingStartup(t *testing.T) {
	root := t.TempDir()
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(root, "truedown.updates.json")
	if err := os.WriteFile(statePath, []byte(`{"schemaVersion":1,"enginePreference":"next","unexpected":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	manager := newTestManager(t, root, stablePath, Options{})
	snapshot := manager.Snapshot()
	if snapshot.Engine.Active != EngineStable || !strings.Contains(snapshot.Error, "ignored invalid update settings") {
		t.Fatalf("invalid update state did not fail safely: %+v", snapshot)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatalf("invalid state was not moved aside: %v", err)
	}
	matches, err := filepath.Glob(statePath + ".invalid-*")
	if err != nil || len(matches) != 1 {
		t.Fatalf("invalid state preservation matches=%v err=%v", matches, err)
	}
}

func TestNullUpdateStateFallsBackWithoutBecomingValidConfiguration(t *testing.T) {
	root := t.TempDir()
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(root, "truedown.updates.json")
	if err := os.WriteFile(statePath, []byte("null\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager, err := New(Options{
		BaseDir: root, DataDir: root, StableEnginePath: stablePath,
		InspectEngine: func(string) (string, string, error) { return EngineStable, "1.37.0", nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(manager.Snapshot().Error, "JSON object") {
		t.Fatalf("null update state was not reported as invalid: %+v", manager.Snapshot())
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatalf("invalid update state remained active: %v", err)
	}
}

func TestEngineStartupFailureFallsBackWithoutChangingPreference(t *testing.T) {
	root := t.TempDir()
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	manager := newTestManager(t, root, stablePath, Options{})
	manager.mu.Lock()
	manager.state.EnginePreference = EngineNext
	manager.active = activeEngine{Kind: EngineNext, Version: "2.5.6", Path: filepath.Join(root, "engines", "next.exe")}
	manager.mu.Unlock()

	if path := manager.FallbackToStable(errors.New("exit status 28")); path != stablePath {
		t.Fatalf("fallback path=%q, want %q", path, stablePath)
	}
	snapshot := manager.Snapshot()
	if snapshot.Engine.Active != EngineStable || snapshot.Engine.Preference != EngineNext || !snapshot.Engine.RestartRequired {
		t.Fatalf("fallback snapshot=%+v", snapshot)
	}
	if !strings.Contains(snapshot.Error, "exit status 28") {
		t.Fatalf("fallback reason was not retained: %+v", snapshot)
	}
}

func TestPersistedStateOmitsZeroLastCheckedAt(t *testing.T) {
	root := t.TempDir()
	stablePath := filepath.Join(root, "aria2c.exe")
	if err := os.WriteFile(stablePath, []byte("stable"), 0700); err != nil {
		t.Fatal(err)
	}
	manager := newTestManager(t, root, stablePath, Options{})
	manager.mu.Lock()
	err := manager.persistLocked()
	manager.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(root, "truedown.updates.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "lastCheckedAt") {
		t.Fatalf("zero lastCheckedAt was persisted: %s", data)
	}
}

func TestTamperedNativeStageIsDiscardedBeforeHelperLaunch(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("native update helper ownership is Windows-specific")
	}
	transaction, _ := nativeFixture(t)
	manager := &Manager{baseDir: transaction.Directory, nativeExecutable: filepath.Join(transaction.Directory, "TrueDown.exe"),
		updatesDir: filepath.Dir(transaction.Stage), statePath: transaction.StatePath, currentBuild: 1,
		state: persistedState{SchemaVersion: 1, EnginePreference: EngineStable}}
	files := []nativeFile{}
	for _, file := range transaction.Files {
		files = append(files, file.New)
	}
	manager.state.PendingUpdate = &pendingAppUpdate{Version: "truedown-build-2", Build: 2,
		File: filepath.Base(transaction.Stage), SHA256: strings.Repeat("a", 64), NativeFiles: files}
	if err := manager.persistLocked(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(transaction.Stage, "truedown-cli.exe"), []byte("MZ-tampered"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := manager.LaunchPendingApply(transaction.Arguments); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("tampered native stage error=%v", err)
	}
	if manager.HasPendingUpdate() {
		t.Fatal("tampered native stage remained pending")
	}
	if _, err := os.Stat(transaction.Stage); !os.IsNotExist(err) {
		t.Fatalf("tampered stage was not removed: %v", err)
	}
	for _, file := range transaction.Files {
		if err := verifyNativeFile(transaction.Directory, file.Old); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCopyVerifiedExecutableRejectsStagedFileChangedAfterManifestCheck(t *testing.T) {
	root := t.TempDir()
	stagedPath := filepath.Join(root, "staged.exe")
	candidatePath := filepath.Join(root, "candidate.exe")
	original := []byte("MZ-original signed executable")
	if err := os.WriteFile(stagedPath, original, 0700); err != nil {
		t.Fatal(err)
	}
	expectedSHA, expectedSize, err := hashFile(stagedPath, maxExecutableBytes)
	if err != nil {
		t.Fatal(err)
	}
	tampered := append([]byte(nil), original...)
	tampered[len(tampered)-1] ^= 1
	if err := os.WriteFile(stagedPath, tampered, 0700); err != nil {
		t.Fatal(err)
	}
	if err := copyVerifiedExecutable(stagedPath, candidatePath, expectedSHA, expectedSize); err == nil {
		t.Fatal("candidate copied from a replaced staged executable passed manifest verification")
	}
	if _, err := os.Stat(candidatePath); !os.IsNotExist(err) {
		t.Fatalf("unverified candidate was not removed: %v", err)
	}
	if err := os.WriteFile(candidatePath, original, 0700); err != nil {
		t.Fatal(err)
	}
	if err := copyVerifiedExecutable(stagedPath, candidatePath, expectedSHA, expectedSize); err == nil {
		t.Fatal("tampered source accepted")
	}
	if saved, err := os.ReadFile(candidatePath); err != nil || string(saved) != string(original) {
		t.Fatalf("failed replacement damaged the existing backup: %v", err)
	}
}

func newTestManager(t *testing.T, root, stablePath string, overrides Options) *Manager {
	t.Helper()
	options := overrides
	options.BaseDir = root
	options.DataDir = root
	options.StableEnginePath = stablePath
	if options.InspectEngine == nil {
		options.InspectEngine = func(string) (string, string, error) { return EngineStable, "1.37.0", nil }
	}
	manager, err := New(options)
	if err != nil {
		t.Fatal(err)
	}
	return manager
}

func makeReleaseArchive(t *testing.T) ([]byte, []nativeFile) {
	t.Helper()
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	files := []nativeFile{}
	for _, name := range nativeNames {
		payload := nativePayload(name, 2)
		files = append(files, nativeMetadata(name, payload))
		entry, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write(payload); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes(), files
}

func sha256Hex(data []byte) string {
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}
