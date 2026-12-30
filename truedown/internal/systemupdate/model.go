package systemupdate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"truedown/internal/netproxy"
	"truedown/internal/profile"

	"truedown/internal/safefile"
)

const (
	EngineStable       = "stable"
	EngineNext         = "next"
	EnginePreviousNext = "previous-next"

	stateSchemaVersion = 1
	maxEngineBytes     = 64 * 1024 * 1024

	defaultTrueDownReleasesURL = "https://api.github.com/repos/truewayd/KDownloader/releases?per_page=50"
	defaultNextReleaseURL      = "https://api.github.com/repos/AnInsomniacy/aria2-next/releases/tags/v"
)

var (
	canonicalVersionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	stableVersionPattern    = regexp.MustCompile(`(?mi)^aria2 version ([0-9]+\.[0-9]+\.[0-9]+)\s*$`)
	nextVersionPattern      = regexp.MustCompile(`(?mi)^aria2(?: next|-next) version ([0-9]+\.[0-9]+\.[0-9]+)\s*$`)
	updateHelperPattern     = regexp.MustCompile(`^TrueDown-updater-[0-9]+\.exe$`)
	nativeHelperPattern     = regexp.MustCompile(`^TrueDown-native-updater-[0-9a-f]{48}\.exe$`)
)

type Options struct {
	BaseDir               string
	DataDir               string
	Paths                 profile.Paths
	StableEnginePath      string
	CurrentVersion        string
	ProductVersion        string
	CurrentBuild          int64
	CurrentCommit         string
	DisableProgramUpdates bool
	NativeExecutable      string

	HTTPClient            *http.Client
	Proxy                 func(*http.Request) (*url.URL, error)
	DownloadAsset         func(context.Context, string, string, string, int64, func(DownloadProgress)) (string, error)
	CleanupAsset          func(directory, name, sha256 string, size int64) error
	TrueDownReleasesURL   string
	NextReleaseURL        string
	NextReleaseVersion    string
	NextReleaseSHA256     string
	AllowInsecureLoopback bool
	InspectEngine         func(string) (kind, version string, err error)
	Now                   func() time.Time
}

type Settings struct {
	AutoUpdateTrueDown *bool `json:"autoUpdateTrueDown,omitempty"`
	AutoUpdateNext     *bool `json:"autoUpdateNext,omitempty"`
}

type TrueDownStatus struct {
	Error                    string     `json:"error,omitempty"`
	ProductVersion           string     `json:"productVersion,omitempty"`
	Version                  string     `json:"version"`
	Build                    int64      `json:"build"`
	Commit                   string     `json:"commit,omitempty"`
	Supported                bool       `json:"supported"`
	AutoUpdate               bool       `json:"autoUpdate"`
	UpdateAvailable          bool       `json:"updateAvailable"`
	AvailableVersion         string     `json:"availableVersion,omitempty"`
	AvailableBuild           int64      `json:"availableBuild,omitempty"`
	PendingVersion           string     `json:"pendingVersion,omitempty"`
	PendingBuild             int64      `json:"pendingBuild,omitempty"`
	RestartRequired          bool       `json:"restartRequired"`
	RestartNeedsConfirmation bool       `json:"restartNeedsConfirmation"`
	ManualRestartOnly        bool       `json:"manualRestartOnly,omitempty"`
	RestartRetryAt           *time.Time `json:"restartRetryAt,omitempty"`
	LastCheckedAt            *time.Time `json:"lastCheckedAt,omitempty"`
}

type EngineStatus struct {
	Error                  string     `json:"error,omitempty"`
	Preference             string     `json:"preference"`
	Active                 string     `json:"active"`
	ActiveVersion          string     `json:"activeVersion,omitempty"`
	StableVersion          string     `json:"stableVersion,omitempty"`
	NextInstalled          bool       `json:"nextInstalled"`
	NextInstalledVersion   string     `json:"nextInstalledVersion,omitempty"`
	NextAvailableVersion   string     `json:"nextAvailableVersion,omitempty"`
	NextRecommendedVersion string     `json:"nextRecommendedVersion,omitempty"`
	NextRollbackVersion    string     `json:"nextRollbackVersion,omitempty"`
	NextBlockedVersion     string     `json:"nextBlockedVersion,omitempty"`
	RestartRequired        bool       `json:"restartRequired"`
	ManualUpdatesOnly      bool       `json:"manualUpdatesOnly"`
	AutoUpdate             bool       `json:"autoUpdate"`
	AutoUpdateSupported    bool       `json:"autoUpdateSupported"`
	LastCheckedAt          *time.Time `json:"lastCheckedAt,omitempty"`
}

type Snapshot struct {
	TrueDown TrueDownStatus    `json:"trueDown"`
	Engine   EngineStatus      `json:"engine"`
	Busy     string            `json:"busy,omitempty"`
	Error    string            `json:"error,omitempty"`
	Download *DownloadProgress `json:"download,omitempty"`
}

// DownloadProgress is the current updater-owned task, independent of list filters.
type DownloadProgress struct {
	TaskID          int64  `json:"taskId"`
	Status          string `json:"status"`
	CompletedLength int64  `json:"completedLength"`
	TotalLength     int64  `json:"totalLength"`
	DownloadSpeed   int64  `json:"downloadSpeed"`
}

type installedEngine struct {
	Version string `json:"version"`
	File    string `json:"file"`
	SHA256  string `json:"sha256"`
}

type pendingAppUpdate struct {
	Version     string       `json:"version"`
	Build       int64        `json:"build"`
	File        string       `json:"file"`
	SHA256      string       `json:"sha256"`
	NativeFiles []nativeFile `json:"nativeFiles,omitempty"`

	// Display hint only. The automatic restart path always rechecks the guard.
	manualRestartOnly bool
}

type persistedState struct {
	SchemaVersion      int               `json:"schemaVersion"`
	AutoUpdateTrueDown bool              `json:"autoUpdateTrueDown"`
	AutoUpdateNext     bool              `json:"autoUpdateNext"`
	NextLastCheckedAt  time.Time         `json:"nextLastCheckedAt,omitzero"`
	PreviousNextEngine *installedEngine  `json:"previousNextEngine,omitempty"`
	NextFailedVersion  string            `json:"nextFailedVersion,omitempty"`
	EnginePreference   string            `json:"enginePreference"`
	NextEngine         *installedEngine  `json:"nextEngine,omitempty"`
	PendingUpdate      *pendingAppUpdate `json:"pendingUpdate,omitempty"`
	LastCheckedAt      time.Time         `json:"lastCheckedAt,omitzero"`
	LastUpdateError    string            `json:"lastUpdateError,omitempty"`
	NextUpdateError    string            `json:"nextUpdateError,omitempty"`
}

type activeEngine struct {
	Kind    string
	Version string
	Path    string
	File    string
}

// EngineSpec identifies one verified download-engine executable. Paths are
// consumed only inside TrueDown and are never serialized by the HTTP API.
type EngineSpec struct {
	Kind    string
	Version string
	Path    string
	File    string
}

type availableAppUpdate struct {
	Version      string
	Build        int64
	ManifestURL  string
	ManifestSize int64
	ArchiveURL   string
	ArchiveSize  int64
	ArchiveName  string
	ReleaseURL   string
	PublishedAt  time.Time
}

type availableNextUpdate struct {
	Version      string
	BinaryName   string
	BinaryURL    string
	BinarySize   int64
	ChecksumName string
	ChecksumURL  string
}

type Manager struct {
	mu              sync.RWMutex
	applyMu         sync.Mutex
	cleanupMu       sync.Mutex
	cleanupFailures map[updateDownload]string

	baseDir                string
	updatesDir             string
	enginesDir             string
	statePath              string
	cleanupPath            string
	stableEnginePath       string
	currentExe             string
	currentVersion         string
	productVersion         string
	currentBuild           int64
	programUpdatesDisabled bool
	nativeExecutable       string
	currentCommit          string

	client                *http.Client
	downloadAsset         func(context.Context, string, string, string, int64, func(DownloadProgress)) (string, error)
	downloadProgress      *DownloadProgress
	cleanupAsset          func(string, string, string, int64) error
	trueDownReleasesURL   string
	nextReleaseURL        string
	nextReleaseVersion    string
	nextReleaseSHA256     string
	allowInsecureLoopback bool
	inspectEngine         func(string) (string, string, error)
	now                   func() time.Time

	state                  persistedState
	active                 activeEngine
	stableVersion          string
	availableApp           *availableAppUpdate
	availableNext          *availableNextUpdate
	busy                   string
	lastError              string
	lastErrorScope         string
	restart                func() error
	restartWithMode        func(bool) error
	applyLaunched          bool
	applyRetry             automaticApplyRetry
	prunedNativeState      bool
	wakeAutomatic          chan struct{}
	checkNextAutomatically func(context.Context)
	applyNextAutomatically func()
}

func New(options Options) (*Manager, error) {
	baseDir, err := filepath.Abs(options.BaseDir)
	if err != nil {
		return nil, fmt.Errorf("resolve TrueDown directory: %w", err)
	}
	dataDir, err := filepath.Abs(options.DataDir)
	if err != nil {
		return nil, fmt.Errorf("resolve TrueDown data directory: %w", err)
	}
	paths := options.Paths
	if paths.Config == "" {
		paths = profile.FlatPaths(dataDir)
	}
	stablePath, err := filepath.Abs(options.StableEnginePath)
	if err != nil {
		return nil, fmt.Errorf("resolve built-in aria2 path: %w", err)
	}
	currentExe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("resolve TrueDown executable: %w", err)
	}
	currentExe, err = filepath.Abs(currentExe)
	if err != nil {
		return nil, fmt.Errorf("resolve TrueDown executable: %w", err)
	}
	client := options.HTTPClient
	if client == nil {
		proxy := options.Proxy
		if proxy == nil {
			proxy = netproxy.System
		}
		// Metadata has a total deadline. Asset streams have an idle deadline.
		client = &http.Client{Transport: netproxy.NewTransport(proxy)}
	}
	now := options.Now
	if now == nil {
		now = time.Now
	}
	inspect := options.InspectEngine
	if inspect == nil {
		inspect = inspectEngineBinary
	}
	trueDownURL := strings.TrimSpace(options.TrueDownReleasesURL)
	if trueDownURL == "" {
		trueDownURL = defaultTrueDownReleasesURL
	}
	nextURL := strings.TrimSpace(options.NextReleaseURL)
	policy, err := reviewedNextRelease()
	if err != nil {
		return nil, err
	}
	nextVersion, nextSHA256 := policy.Version, policy.Windows[runtime.GOARCH]
	if options.NextReleaseVersion != "" || options.NextReleaseSHA256 != "" {
		if !canonicalVersionPattern.MatchString(options.NextReleaseVersion) || normalizeSHA256(options.NextReleaseSHA256) == "" {
			return nil, fmt.Errorf("NEXT release override requires a canonical version and SHA-256")
		}
		nextVersion, nextSHA256 = options.NextReleaseVersion, strings.ToLower(options.NextReleaseSHA256)
	}
	if nextURL == "" {
		nextURL = defaultNextReleaseURL + nextVersion
	}
	manager := &Manager{
		baseDir:                filepath.Clean(baseDir),
		updatesDir:             paths.File(profile.StagedUpdates),
		enginesDir:             paths.File(profile.Engines),
		statePath:              paths.File(profile.UpdateState),
		cleanupPath:            paths.File(profile.UpdateDownloads),
		stableEnginePath:       filepath.Clean(stablePath),
		currentExe:             filepath.Clean(currentExe),
		currentVersion:         strings.TrimSpace(options.CurrentVersion),
		productVersion:         strings.TrimSpace(options.ProductVersion),
		wakeAutomatic:          make(chan struct{}, 1),
		currentBuild:           options.CurrentBuild,
		programUpdatesDisabled: options.DisableProgramUpdates || options.NativeExecutable == "",
		currentCommit:          strings.TrimSpace(options.CurrentCommit),
		client:                 client,
		downloadAsset:          options.DownloadAsset,
		cleanupAsset:           options.CleanupAsset,
		trueDownReleasesURL:    trueDownURL,
		nextReleaseURL:         nextURL,
		nextReleaseVersion:     nextVersion,
		nextReleaseSHA256:      nextSHA256,
		allowInsecureLoopback:  options.AllowInsecureLoopback,
		inspectEngine:          inspect,
		now:                    now,
		state: persistedState{
			SchemaVersion:      stateSchemaVersion,
			AutoUpdateTrueDown: true,
			AutoUpdateNext:     true,
			EnginePreference:   EngineStable,
		},
	}
	if options.NativeExecutable != "" {
		if runtime.GOOS != "windows" || filepath.Dir(options.NativeExecutable) != manager.baseDir ||
			filepath.Base(options.NativeExecutable) != "TrueDown.exe" {
			return nil, fmt.Errorf("native updater requires the packaged TrueDown.exe beside its core")
		}
		if _, _, err := nativeHash(options.NativeExecutable, maxExecutableBytes); err != nil {
			return nil, fmt.Errorf("inspect native executable: %w", err)
		}
		manager.nativeExecutable = options.NativeExecutable
	}
	clientCopy := *client
	clientCopy.CheckRedirect = manager.checkRedirect
	manager.client = &clientCopy
	if manager.currentVersion == "" {
		manager.currentVersion = "dev"
	}
	if err := manager.loadState(); err != nil {
		manager.lastError = fmt.Sprintf("ignored invalid update settings and used the built-in stable engine: %v", err)
		manager.lastErrorScope = EngineNext
		invalidPath := fmt.Sprintf("%s.invalid-%d", manager.statePath, manager.now().UnixNano())
		if renameErr := os.Rename(manager.statePath, invalidPath); renameErr != nil && !os.IsNotExist(renameErr) {
			manager.lastError += fmt.Sprintf("; could not preserve the invalid file: %v", renameErr)
		}
	} else if manager.prunedNativeState {
		if err := manager.persistLocked(); err != nil {
			return nil, fmt.Errorf("finalize native update state: %w", err)
		}
	}
	manager.resolveActiveEngine()
	return manager, nil
}

func (m *Manager) EnginePath() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.active.Path
}

func (m *Manager) ActiveEngine() EngineSpec {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return engineSpec(m.active)
}

// PreferredEngine resolves and revalidates the saved engine preference. It is
// used immediately before a live engine transition so a replaced or damaged
// managed binary cannot be started merely because it was valid at launch.
func (m *Manager) PreferredEngine() (EngineSpec, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	resolved, err := m.resolveEngineLocked(m.state.EnginePreference)
	if err != nil {
		return EngineSpec{}, err
	}
	return engineSpec(resolved), nil
}

// ActivateEngine updates the process-local active engine after the downloader
// runtime has successfully started the exact verified executable.
func (m *Manager) ActivateEngine(spec EngineSpec) (Snapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	resolved, err := m.resolveEngineLocked(spec.Kind)
	if err != nil {
		return m.snapshotLocked(), err
	}
	if !sameEngineSpec(spec, engineSpec(resolved)) {
		return m.snapshotLocked(), fmt.Errorf("active download engine does not match the verified selection")
	}
	m.active = resolved
	m.lastError = ""
	m.lastErrorScope = ""
	return m.snapshotLocked(), nil
}

func (m *Manager) RecordEngineError(err error) Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	message := ""
	if err != nil {
		message = truncate(err.Error(), 1024)
	}
	next := m.state
	next.NextUpdateError = message
	m.lastError, m.lastErrorScope = message, EngineNext
	if persistErr := m.persistStateLocked(next); persistErr != nil {
		m.lastError = firstNonEmpty(message, fmt.Sprintf("persist engine result: %v", persistErr))
	}
	return m.snapshotLocked()
}

// FallbackToStable keeps the saved NEXT preference but records that the
// selected engine could not start in this process. A later restart may retry
// NEXT after it has been updated or repaired.
func (m *Manager) FallbackToStable(reason error) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.active = activeEngine{
		Kind:    EngineStable,
		Version: m.stableVersion,
		Path:    m.stableEnginePath,
		File:    filepath.Base(m.stableEnginePath),
	}
	m.lastError = "Aria2 Next could not start; using the built-in stable engine"
	m.lastErrorScope = EngineNext
	if reason != nil {
		m.lastError += ": " + truncate(reason.Error(), 1024)
	}
	return m.active.Path
}

func (m *Manager) SetRestartCallback(callback func() error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.restart = callback
}

func (m *Manager) SetRestartHandler(callback func(bool) error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.restartWithMode = callback
}

func (m *Manager) Snapshot() Snapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshotLocked()
}

func (m *Manager) snapshotLocked() Snapshot {
	status := Snapshot{
		TrueDown: TrueDownStatus{
			ProductVersion: m.productVersion,
			Version:        m.currentVersion,
			Build:          m.currentBuild,
			Commit:         m.currentCommit,
			Supported:      !m.programUpdatesDisabled && runtime.GOOS == "windows" && m.currentBuild > 0,
			AutoUpdate:     m.state.AutoUpdateTrueDown,
		},
		Engine: EngineStatus{
			Preference:          m.state.EnginePreference,
			Active:              m.active.Kind,
			ActiveVersion:       m.active.Version,
			StableVersion:       m.stableVersion,
			ManualUpdatesOnly:   !m.state.AutoUpdateNext,
			AutoUpdate:          m.state.AutoUpdateNext,
			AutoUpdateSupported: runtime.GOOS == "windows",
		},
		Busy:  m.busy,
		Error: firstNonEmpty(m.lastError, firstNonEmpty(m.state.NextUpdateError, m.state.LastUpdateError)),
	}
	status.TrueDown.Error = m.state.LastUpdateError
	status.Engine.Error = m.state.NextUpdateError
	if m.lastErrorScope == EngineNext {
		status.Engine.Error = firstNonEmpty(m.lastError, status.Engine.Error)
	} else if m.lastErrorScope != "" {
		status.TrueDown.Error = firstNonEmpty(m.lastError, status.TrueDown.Error)
	}
	if m.downloadProgress != nil {
		progress := *m.downloadProgress
		status.Download = &progress
	}
	if !m.state.LastCheckedAt.IsZero() {
		lastChecked := m.state.LastCheckedAt
		status.TrueDown.LastCheckedAt = &lastChecked
	}
	if !m.state.NextLastCheckedAt.IsZero() {
		checked := m.state.NextLastCheckedAt
		status.Engine.LastCheckedAt = &checked
	}
	if m.availableApp != nil && m.availableApp.Build > m.currentBuild {
		status.TrueDown.UpdateAvailable = true
		status.TrueDown.AvailableVersion = m.availableApp.Version
		status.TrueDown.AvailableBuild = m.availableApp.Build
	}
	if pending := m.state.PendingUpdate; !m.programUpdatesDisabled && pending != nil && pending.Build > m.currentBuild {
		status.TrueDown.PendingVersion = pending.Version
		status.TrueDown.PendingBuild = pending.Build
		status.TrueDown.RestartRequired = true
		status.TrueDown.ManualRestartOnly = pending.manualRestartOnly
		if m.state.AutoUpdateTrueDown && m.applyRetry.stage == pending && !m.applyLaunched {
			retryAt := m.applyRetry.at
			status.TrueDown.RestartRetryAt = &retryAt
		}
	}
	if next := m.state.NextEngine; next != nil {
		status.Engine.NextInstalled = true
		status.Engine.NextInstalledVersion = next.Version
	}
	if m.availableNext != nil {
		status.Engine.NextAvailableVersion = m.availableNext.Version
	}
	status.Engine.NextRecommendedVersion = m.nextReleaseVersion
	status.Engine.NextBlockedVersion = m.state.NextFailedVersion
	if current, previous := m.state.NextEngine, m.state.PreviousNextEngine; current != nil && previous != nil && compareEngineVersions(previous.Version, current.Version) < 0 {
		status.Engine.NextRollbackVersion = previous.Version
	}
	status.Engine.RestartRequired = m.engineRestartRequiredLocked()
	return status
}

func (m *Manager) engineRestartRequiredLocked() bool {
	if m.state.EnginePreference != m.active.Kind {
		return true
	}
	if m.state.EnginePreference == EngineNext && m.state.NextEngine != nil {
		return m.active.File != m.state.NextEngine.File
	}
	return false
}

func (m *Manager) SetSettings(settings Settings) (Snapshot, error) {
	if settings.AutoUpdateTrueDown == nil && settings.AutoUpdateNext == nil {
		return Snapshot{}, fmt.Errorf("provide an automatic update preference")
	}
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.applyLaunched {
		return Snapshot{}, fmt.Errorf("TrueDown is already applying an update")
	}
	next := m.state
	if settings.AutoUpdateTrueDown != nil {
		next.AutoUpdateTrueDown = *settings.AutoUpdateTrueDown
		if next.AutoUpdateTrueDown && !m.state.AutoUpdateTrueDown {
			next.LastCheckedAt = time.Time{}
		}
	}
	if settings.AutoUpdateNext != nil {
		next.AutoUpdateNext = *settings.AutoUpdateNext
		if next.AutoUpdateNext && !m.state.AutoUpdateNext {
			next.NextLastCheckedAt = time.Time{}
		}
	}
	programChanged := next.AutoUpdateTrueDown != m.state.AutoUpdateTrueDown
	wake := next.AutoUpdateTrueDown && programChanged || next.AutoUpdateNext && !m.state.AutoUpdateNext
	if err := m.persistStateLocked(next); err != nil {
		return Snapshot{}, err
	}
	if programChanged {
		m.applyRetry = automaticApplyRetry{}
	}
	if wake {
		select {
		case m.wakeAutomatic <- struct{}{}:
		default:
		}
	}
	return m.snapshotLocked(), nil
}

func (m *Manager) SelectEngine(engine string) (Snapshot, error) {
	engine = strings.ToLower(strings.TrimSpace(engine))
	if engine != EngineStable && engine != EngineNext && engine != EnginePreviousNext {
		return Snapshot{}, fmt.Errorf("engine must be stable, next or previous-next")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.busy != "" {
		return Snapshot{}, fmt.Errorf("update operation %q is still running", m.busy)
	}
	if engine == EngineNext && m.state.NextEngine == nil {
		return Snapshot{}, fmt.Errorf("install an Aria2 Next engine before selecting it")
	}
	next := m.state
	if engine == EnginePreviousNext {
		current, previous := next.NextEngine, next.PreviousNextEngine
		if current == nil || previous == nil || compareEngineVersions(previous.Version, current.Version) >= 0 {
			return Snapshot{}, fmt.Errorf("no previous NEXT version is available for rollback")
		}
		if _, err := m.resolveNextEngineLocked(previous); err != nil {
			return Snapshot{}, fmt.Errorf("validate rollback NEXT: %w", err)
		}
		next.NextEngine, next.PreviousNextEngine = previous, current
		next.NextFailedVersion = current.Version
		engine = EngineNext
	}
	next.EnginePreference = engine
	next.NextUpdateError = ""
	if err := m.persistStateLocked(next); err != nil {
		return Snapshot{}, err
	}
	m.lastError = ""
	m.lastErrorScope = ""
	return m.snapshotLocked(), nil
}

func (m *Manager) RequestRestart() error {
	return m.requestRestart(false)
}

func (m *Manager) requestRestart(automatic bool) (restartErr error) {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	if m.programUpdatesDisabled {
		return fmt.Errorf("program updates belong to the external launcher")
	}
	m.mu.RLock()
	if automatic && (!m.state.AutoUpdateTrueDown || m.busy != "" || m.applyLaunched) {
		m.mu.RUnlock()
		return nil
	}
	if m.busy != "" || m.applyLaunched {
		m.mu.RUnlock()
		return fmt.Errorf("an update operation is already running")
	}
	pending := m.state.PendingUpdate
	restart := m.restart
	restartWithMode := m.restartWithMode
	retry := m.applyRetry
	m.mu.RUnlock()
	if pending == nil || pending.Build <= m.currentBuild {
		return fmt.Errorf("no staged TrueDown update is ready")
	}
	if automatic {
		if retry.stage == pending && m.now().Before(retry.at) {
			return nil
		}
		defer func() {
			if restartErr != nil {
				m.scheduleApplyRetry(pending, restartErr)
			}
		}()
		failed, err := m.isFailedBuild(pending.Build)
		if failed || err != nil {
			return err
		}
	}
	if restartWithMode != nil {
		return restartWithMode(automatic)
	}
	if restart == nil {
		return fmt.Errorf("restart is unavailable")
	}
	return restart()
}

func (m *Manager) HasPendingUpdate() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return !m.programUpdatesDisabled && m.state.PendingUpdate != nil && m.state.PendingUpdate.Build > m.currentBuild
}

func (m *Manager) begin(operation string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.applyLaunched {
		return fmt.Errorf("TrueDown is restarting to apply an update")
	}
	if m.busy != "" {
		return fmt.Errorf("update operation %q is still running", m.busy)
	}
	m.busy = operation
	m.lastError = ""
	m.lastErrorScope = ""
	if operation == "next-engine" {
		m.state.NextUpdateError = ""
	} else {
		m.state.LastUpdateError = ""
	}
	return nil
}

func (m *Manager) finish(err error) {
	defer m.cleanupUpdateDownloads()
	m.mu.Lock()
	defer m.mu.Unlock()
	operation := m.busy
	m.busy = ""
	m.downloadProgress = nil
	message := ""
	if err != nil {
		m.lastError = truncate(err.Error(), 1024)
		message = m.lastError
		m.lastErrorScope = "truedown"
		if operation == "next-engine" {
			m.lastErrorScope = EngineNext
		}
	}
	if operation == "next-engine" {
		m.state.NextUpdateError = message
	} else {
		m.state.LastUpdateError = message
		if err == nil {
			m.applyRetry = automaticApplyRetry{}
		}
	}
	if persistErr := m.persistLocked(); persistErr != nil {
		m.lastError = firstNonEmpty(m.lastError, fmt.Sprintf("persist update result: %v", persistErr))
		m.lastErrorScope = "truedown"
		if operation == "next-engine" {
			m.lastErrorScope = EngineNext
		}
	}
}

func (m *Manager) resolveActiveEngine() {
	kind, version, err := m.inspectEngine(m.stableEnginePath)
	if err == nil && kind == EngineStable {
		m.stableVersion = version
	}
	m.active = activeEngine{
		Kind:    EngineStable,
		Version: m.stableVersion,
		Path:    m.stableEnginePath,
		File:    filepath.Base(m.stableEnginePath),
	}
	if m.state.EnginePreference != EngineNext || m.state.NextEngine == nil {
		return
	}
	m.lastErrorScope = EngineNext
	nextPath, err := m.installedEnginePath(m.state.NextEngine)
	if err != nil {
		m.lastError = err.Error()
		return
	}
	digest, size, err := hashFile(nextPath, maxEngineBytes)
	if err != nil {
		m.lastError = fmt.Sprintf("validate installed Aria2 Next: %v", err)
		return
	}
	if size <= 0 || !strings.EqualFold(digest, m.state.NextEngine.SHA256) {
		m.lastError = "installed Aria2 Next failed its SHA-256 check; using built-in aria2"
		return
	}
	kind, version, err = m.inspectEngine(nextPath)
	if err != nil || kind != EngineNext || version != m.state.NextEngine.Version {
		m.lastError = "installed Aria2 Next failed its version check; using built-in aria2"
		return
	}
	m.active = activeEngine{Kind: EngineNext, Version: version, Path: nextPath, File: m.state.NextEngine.File}
}

func (m *Manager) resolveEngineLocked(kind string) (activeEngine, error) {
	switch kind {
	case EngineStable:
		resolvedKind, version, err := m.inspectEngine(m.stableEnginePath)
		if err != nil {
			return activeEngine{}, fmt.Errorf("validate built-in aria2: %w", err)
		}
		if resolvedKind != EngineStable {
			return activeEngine{}, fmt.Errorf("built-in aria2 has unexpected engine kind %q", resolvedKind)
		}
		return activeEngine{
			Kind: EngineStable, Version: version, Path: m.stableEnginePath,
			File: filepath.Base(m.stableEnginePath),
		}, nil
	case EngineNext:
		return m.resolveNextEngineLocked(m.state.NextEngine)
	default:
		return activeEngine{}, fmt.Errorf("engine must be stable or next")
	}
}

func (m *Manager) resolveNextEngineLocked(engine *installedEngine) (activeEngine, error) {
	if engine == nil {
		return activeEngine{}, fmt.Errorf("install an Aria2 Next engine before selecting it")
	}
	nextPath, err := m.installedEnginePath(engine)
	if err != nil {
		return activeEngine{}, err
	}
	digest, size, err := hashFile(nextPath, maxEngineBytes)
	if err != nil {
		return activeEngine{}, fmt.Errorf("validate installed Aria2 Next: %w", err)
	}
	if size <= 0 || !strings.EqualFold(digest, engine.SHA256) {
		return activeEngine{}, fmt.Errorf("installed Aria2 Next failed its SHA-256 check")
	}
	resolvedKind, version, err := m.inspectEngine(nextPath)
	if err != nil {
		return activeEngine{}, fmt.Errorf("validate installed Aria2 Next: %w", err)
	}
	if resolvedKind != EngineNext || version != engine.Version {
		return activeEngine{}, fmt.Errorf("installed Aria2 Next failed its version check")
	}
	return activeEngine{
		Kind: EngineNext, Version: version, Path: nextPath, File: engine.File,
	}, nil
}

func engineSpec(engine activeEngine) EngineSpec {
	return EngineSpec{Kind: engine.Kind, Version: engine.Version, Path: engine.Path, File: engine.File}
}

func sameEngineSpec(left, right EngineSpec) bool {
	return left.Kind == right.Kind && left.Version == right.Version && left.File == right.File &&
		strings.EqualFold(filepath.Clean(left.Path), filepath.Clean(right.Path))
}

func (m *Manager) installedEnginePath(engine *installedEngine) (string, error) {
	if engine == nil || !canonicalVersionPattern.MatchString(engine.Version) {
		return "", fmt.Errorf("invalid installed Aria2 Next metadata")
	}
	if filepath.Base(engine.File) != engine.File || engine.File == "." || engine.File == "" {
		return "", fmt.Errorf("invalid installed Aria2 Next filename")
	}
	path := filepath.Clean(filepath.Join(m.enginesDir, engine.File))
	root := filepath.Clean(m.enginesDir) + string(os.PathSeparator)
	if !strings.HasPrefix(strings.ToLower(path), strings.ToLower(root)) {
		return "", fmt.Errorf("installed Aria2 Next path escapes the engines directory")
	}
	return path, nil
}

func (m *Manager) loadState() error {
	data, err := safefile.ReadFile(m.statePath, 256*1024)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read update settings: %w", err)
	}
	data, err = requireJSONObject(data, "update settings")
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var state persistedState
	if err := decoder.Decode(&state); err != nil {
		return fmt.Errorf("decode update settings: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("update settings must contain one JSON object")
	}
	if state.SchemaVersion != stateSchemaVersion {
		return fmt.Errorf("unsupported update settings schema %d", state.SchemaVersion)
	}
	if state.EnginePreference != EngineStable && state.EnginePreference != EngineNext {
		return fmt.Errorf("invalid saved engine preference %q", state.EnginePreference)
	}
	if state.NextEngine != nil {
		if _, err := m.installedEnginePath(state.NextEngine); err != nil {
			return err
		}
		if normalizeSHA256(state.NextEngine.SHA256) == "" {
			return fmt.Errorf("invalid installed Aria2 Next SHA-256")
		}
		state.NextEngine.SHA256 = strings.ToLower(state.NextEngine.SHA256)
	}
	if state.PreviousNextEngine != nil {
		if _, err := m.installedEnginePath(state.PreviousNextEngine); err != nil {
			return err
		}
		if normalizeSHA256(state.PreviousNextEngine.SHA256) == "" {
			return fmt.Errorf("invalid previous Aria2 Next SHA-256")
		}
	}
	if state.NextFailedVersion != "" && !canonicalVersionPattern.MatchString(state.NextFailedVersion) {
		return fmt.Errorf("invalid failed NEXT version")
	}
	state.LastUpdateError = truncate(state.LastUpdateError, 1024)
	state.NextUpdateError = truncate(state.NextUpdateError, 1024)
	m.prunedNativeState = false
	if pending := state.PendingUpdate; pending != nil {
		// Retire only the invalid stage, preserving engine selection and preferences.
		pending.SHA256 = normalizeSHA256(pending.SHA256)
		switch {
		case len(pending.NativeFiles) == 0 || pending.Build <= m.currentBuild:
			state.PendingUpdate = nil
		case pending.SHA256 == "" || pending.Build <= 0 || validateNativeFiles(pending.NativeFiles) != nil:
			state.PendingUpdate = nil
			state.LastUpdateError = "staged TrueDown update needs a new download"
		case m.nativeExecutable != "":
			stage, pathErr := m.pendingUpdatePath(pending)
			if pathErr != nil || os.IsNotExist(nativeDirectory(stage)) {
				state.PendingUpdate = nil
				state.LastUpdateError = "staged TrueDown update needs a new download"
			}
		}
		m.prunedNativeState = state.PendingUpdate == nil
		if !m.prunedNativeState {
			pending.manualRestartOnly, _ = m.isFailedBuild(pending.Build)
		}
	}
	m.state = state
	return nil
}

func requireJSONObject(data []byte, description string) ([]byte, error) {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '{' {
		return nil, fmt.Errorf("%s must contain one JSON object", description)
	}
	return data, nil
}

func (m *Manager) persistLocked() error {
	return m.persistStateLocked(m.state)
}

func (m *Manager) persistStateLocked(next persistedState) error {
	next.SchemaVersion = stateSchemaVersion
	// An attempt timestamp survives a crash. Until finish commits the result,
	// a new process must not display that timestamp as a successful check.
	disk := next
	if m.busy == "truedown" && disk.PendingUpdate == nil && disk.LastUpdateError == "" {
		disk.LastUpdateError = "TrueDown update interrupted"
	}
	if m.busy == "next-engine" && disk.NextUpdateError == "" {
		disk.NextUpdateError = "NEXT update interrupted"
	}
	data, err := json.MarshalIndent(disk, "", "  ")
	if err != nil {
		return fmt.Errorf("encode update settings: %w", err)
	}
	if err := writeAtomicFile(m.statePath, append(data, '\n'), 0600); err != nil {
		return fmt.Errorf("persist update settings: %w", err)
	}
	m.state = next
	return nil
}

func inspectEngineBinary(path string) (string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--no-conf=true", "--daemon=false", "--version")
	var output limitedBuffer
	output.limit = 128 * 1024
	cmd.Stdout = &output
	cmd.Stderr = &output
	configureHiddenProcess(cmd)
	if err := cmd.Run(); err != nil {
		return "", "", fmt.Errorf("run engine version check: %w", err)
	}
	if match := nextVersionPattern.FindSubmatch(output.Bytes()); len(match) == 2 {
		return EngineNext, string(match[1]), nil
	}
	if match := stableVersionPattern.FindSubmatch(output.Bytes()); len(match) == 2 {
		return EngineStable, string(match[1]), nil
	}
	return "", "", fmt.Errorf("unrecognized download-engine version output")
}

type limitedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(data []byte) (int, error) {
	original := len(data)
	remaining := b.limit - b.Len()
	if remaining > 0 {
		if len(data) > remaining {
			data = data[:remaining]
		}
		_, _ = b.Buffer.Write(data)
	}
	return original, nil
}

func hashFile(path string, maximum int64) (string, int64, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", 0, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maximum {
		return "", 0, fmt.Errorf("file size is outside the allowed range")
	}
	hash := sha256.New()
	written, err := io.Copy(hash, io.LimitReader(file, maximum+1))
	if err != nil {
		return "", 0, err
	}
	if written != info.Size() {
		return "", 0, fmt.Errorf("file changed while hashing")
	}
	return hex.EncodeToString(hash.Sum(nil)), written, nil
}

func writeAtomicFile(path string, data []byte, mode os.FileMode) error {
	return safefile.WriteFile(path, data, mode)
}

func normalizeSHA256(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if len(value) != sha256.Size*2 {
		return ""
	}
	if _, err := hex.DecodeString(value); err != nil {
		return ""
	}
	return value
}

func parseBuild(value string) (int64, bool) {
	value = strings.TrimPrefix(strings.TrimSpace(value), "truedown-build-")
	build, err := strconv.ParseInt(value, 10, 64)
	return build, err == nil && build > 0
}

func isLoopbackURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return loopbackHost(parsed.Hostname())
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func truncate(value string, maximum int) string {
	if len(value) <= maximum {
		return value
	}
	return value[:maximum]
}
