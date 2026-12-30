package systemupdate

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"truedown/internal/safefile"
)

const nativeApplyArgument = "--truedown-apply-native-update"
const nativeMarkerName = "TrueDown.update.json"
const nativeBypassEnv = "TRUEDOWN_UPDATE_BYPASS"
const nativeStartWait = 5 * time.Second

type nativeReplacement struct {
	New       nativeFile `json:"new"`
	Old       nativeFile `json:"old"`
	OldAbsent bool       `json:"oldAbsent,omitempty"`
}

type nativeExitProcess struct {
	PID     uint32 `json:"pid"`
	Created uint64 `json:"created"`
}

type nativeExitProcesses struct {
	Core    nativeExitProcess `json:"core"`
	Desktop nativeExitProcess `json:"desktop"`
}

type nativeTransaction struct {
	SchemaVersion int                  `json:"schemaVersion"`
	Build         int64                `json:"build"`
	Directory     string               `json:"directory"`
	Stage         string               `json:"stage"`
	StatePath     string               `json:"statePath"`
	HealthPath    string               `json:"healthPath"`
	Token         string               `json:"token"`
	Arguments     []string             `json:"arguments"`
	Files         []nativeReplacement  `json:"files"`
	Outgoing      *nativeExitProcesses `json:"outgoing,omitempty"`
}

type nativeMarker struct {
	SchemaVersion int    `json:"schemaVersion"`
	Transaction   string `json:"transaction"`
	Helper        string `json:"helper"`
	SHA256        string `json:"sha256"`
	Token         string `json:"token"`
}

func RunNativeHelperIfRequested(args []string) (bool, int) {
	if len(args) == 0 || args[0] != nativeApplyArgument {
		return false, 0
	}
	if len(args) != 3 || (args[2] != "apply" && args[2] != "recover") {
		return true, 2
	}
	if err := runNativeTransaction(args[1], args[2] == "recover"); err != nil {
		fmt.Fprintln(os.Stderr, "TrueDown native update failed:", err)
		return true, 1
	}
	return true, 0
}

func (m *Manager) launchNativeApply(arguments []string) error {
	release, busy, err := nativeUpdateLock(m.baseDir)
	if err != nil {
		return err
	}
	if busy {
		return fmt.Errorf("another native update is in progress")
	}
	defer release()
	markerPath := filepath.Join(m.baseDir, nativeMarkerName)
	if _, err := os.Lstat(markerPath); !os.IsNotExist(err) {
		return fmt.Errorf("another native update needs to finish before restarting")
	}
	m.mu.Lock()
	if m.applyLaunched || m.busy != "" {
		m.mu.Unlock()
		return fmt.Errorf("native update already in progress")
	}
	pending := m.state.PendingUpdate
	if pending == nil || pending.Build <= m.currentBuild || len(pending.NativeFiles) == 0 {
		m.mu.Unlock()
		return fmt.Errorf("no complete native update is staged")
	}
	stage, err := m.pendingUpdatePath(pending)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	m.applyLaunched = true
	m.mu.Unlock()
	launched := false
	defer func() {
		if !launched {
			m.mu.Lock()
			m.applyLaunched = false
			m.mu.Unlock()
		}
	}()
	if err := m.verifyPendingStage(pending, stage); err != nil {
		return err
	}
	token, err := randomToken()
	if err != nil {
		return err
	}
	transaction := nativeTransaction{SchemaVersion: 1, Build: pending.Build, Directory: m.baseDir,
		Stage: stage, StatePath: m.statePath, HealthPath: filepath.Join(m.updatesDir, "native-health-"+token), Token: token,
		Arguments: append([]string(nil), arguments...)}
	transaction.Outgoing, err = captureNativeExitProcesses(m.nativeExecutable)
	if err != nil {
		return err
	}
	// Deterministic order: activate the shell last. Every target is replaced by
	// rename-over-existing, so the launch entry point is never temporarily absent.
	for _, name := range nativeNames {
		for _, file := range pending.NativeFiles {
			if file.Name != name {
				continue
			}
			replacement, err := inspectNativeReplacement(m.baseDir, file)
			if err != nil {
				return err
			}
			transaction.Files = append(transaction.Files, replacement)
		}
	}
	transactionPath := filepath.Join(m.updatesDir, "native-apply-"+token+".json")
	if err := validateNativeTransaction(transactionPath, transaction); err != nil {
		return err
	}
	helperPath := filepath.Join(m.updatesDir, "TrueDown-native-updater-"+token+".exe")
	defer func() {
		if !launched {
			_ = os.Remove(helperPath)
			_ = os.Remove(transactionPath)
		}
	}()
	digest, size, err := nativeHash(m.currentExe, maxExecutableBytes)
	if err != nil {
		return err
	}
	if err := copyVerifiedExecutable(m.currentExe, helperPath, digest, size); err != nil {
		return err
	}
	if err := writeNativeJSON(transactionPath, transaction); err != nil {
		return err
	}
	marker := nativeMarker{1, transactionPath, helperPath, digest, token}
	openEvent, err := openNativeEvent(token)
	if err != nil {
		return err
	}
	defer openEvent.close()
	// The installation mutex serializes profile writers; atomic persistence
	// keeps a crash during marker creation from publishing a partial journal.
	if _, err := os.Lstat(markerPath); !os.IsNotExist(err) {
		return fmt.Errorf("another native update needs to finish before restarting")
	}
	if err := writeNativeJSON(markerPath, marker); err != nil {
		return err
	}
	release()
	helper := nativeFile{Name: filepath.Base(helperPath), SHA256: digest, Size: size}
	command, err := startNativeCommand(m.updatesDir, helper, []string{nativeApplyArgument, transactionPath, "apply"}, func(cmd *exec.Cmd) {
		configureNativeHelper(cmd)
		openEvent.inherit(cmd)
	})
	if err != nil {
		_ = os.Remove(markerPath)
		return fmt.Errorf("start native update helper: %w", err)
	}
	_ = command.Process.Release()
	launched = true
	return nil
}

func nativeNotice(name string) bool {
	return name == "THIRD_PARTY_NOTICES.md" || name == "NATIVE_LICENSES.txt"
}

func inspectNativeReplacement(directory string, next nativeFile) (nativeReplacement, error) {
	digest, size, err := nativeHash(filepath.Join(directory, next.Name), nativeLimit(next.Name))
	if err != nil && !(os.IsNotExist(err) && nativeNotice(next.Name)) {
		return nativeReplacement{}, fmt.Errorf("inspect installed %s: %w", next.Name, err)
	}
	return nativeReplacement{New: next, Old: nativeFile{Name: next.Name, Size: size, SHA256: digest}, OldAbsent: err != nil}, nil
}

func nativeDirectory(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("native update directories must be ordinary directories")
	}
	return nil
}

func validateNativeTransaction(path string, transaction nativeTransaction) error {
	if transaction.SchemaVersion != 1 || transaction.Build <= 0 || !validToken(transaction.Token) {
		return fmt.Errorf("invalid native update transaction")
	}
	if outgoing := transaction.Outgoing; outgoing != nil &&
		(outgoing.Core.PID == 0 || outgoing.Desktop.PID == 0 || outgoing.Core.PID == outgoing.Desktop.PID ||
			outgoing.Core.Created == 0 || outgoing.Desktop.Created == 0 || outgoing.Desktop.Created > outgoing.Core.Created) {
		return fmt.Errorf("invalid outgoing native process identities")
	}
	for _, value := range []string{path, transaction.Directory, transaction.Stage, transaction.StatePath, transaction.HealthPath} {
		if !filepath.IsAbs(value) || filepath.Clean(value) != value {
			return fmt.Errorf("native update paths must be canonical and absolute")
		}
	}
	updates := filepath.Dir(path)
	if filepath.Base(path) != "native-apply-"+transaction.Token+".json" || filepath.Dir(transaction.Stage) != updates ||
		filepath.Dir(transaction.StatePath) != filepath.Dir(updates) || transaction.HealthPath != filepath.Join(updates, "native-health-"+transaction.Token) ||
		!strings.HasPrefix(filepath.Base(transaction.Stage), fmt.Sprintf("native-build-%d-", transaction.Build)) {
		return fmt.Errorf("native update paths escaped their managed location")
	}
	if filepath.Dir(transaction.Stage) == transaction.Directory || filepath.Base(transaction.StatePath) != "truedown.updates.json" {
		return fmt.Errorf("invalid native update state location")
	}
	args := transaction.Arguments
	if len(args) == 3 && args[0] == "--background" {
		args = args[1:]
	}
	if len(args) != 2 || args[0] != "--data-dir" ||
		!filepath.IsAbs(args[1]) || len(args[1]) > 4096 || strings.ContainsRune(args[1], 0) {
		return fmt.Errorf("native update restart requires one explicit profile")
	}
	old, next := []nativeFile{}, []nativeFile{}
	for index, file := range transaction.Files {
		if index >= len(nativeNames) || file.New.Name != nativeNames[index] || file.Old.Name != file.New.Name {
			return fmt.Errorf("invalid native replacement order")
		}
		if file.OldAbsent {
			if !nativeNotice(file.Old.Name) || file.Old.Size != 0 || file.Old.SHA256 != "" {
				return fmt.Errorf("only absent installed notices may omit backup metadata")
			}
			old = append(old, file.New)
		} else {
			old = append(old, file.Old)
		}
		next = append(next, file.New)
	}
	if err := validateNativeFiles(old); err != nil {
		return err
	}
	return validateNativeFiles(next)
}

func writeNativeJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return safefile.WriteFile(path, append(data, '\n'), 0600)
}

func readNativeJSON(path string, value any) error {
	data, err := safefile.ReadFile(path, 64<<10)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err == nil {
		return fmt.Errorf("native journal contains multiple values")
	} else if !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func nativeCandidate(transaction nativeTransaction, name string) string {
	return filepath.Join(transaction.Directory, name+".update-new")
}
func nativeBackup(transaction nativeTransaction, name string) string {
	return filepath.Join(transaction.Directory, name+".previous")
}

func prepareNativeFiles(transaction nativeTransaction) error {
	// All backups and candidates are complete and synchronized before the first
	// replacement. A crash during preparation can safely restart the old bundle.
	for _, file := range transaction.Files {
		if file.OldAbsent {
			if _, err := os.Lstat(filepath.Join(transaction.Directory, file.Old.Name)); !os.IsNotExist(err) {
				return fmt.Errorf("installed notice %s is no longer absent", file.Old.Name)
			}
		} else {
			if err := copyVerifiedExecutable(filepath.Join(transaction.Directory, file.Old.Name), nativeBackup(transaction, file.Old.Name), file.Old.SHA256, file.Old.Size); err != nil {
				return err
			}
		}
		if err := copyVerifiedExecutable(filepath.Join(transaction.Stage, file.New.Name), nativeCandidate(transaction, file.New.Name), file.New.SHA256, file.New.Size); err != nil {
			return err
		}
	}
	return nil
}

func replaceNativeFiles(transaction nativeTransaction) error {
	deadline := time.Now().Add(45 * time.Second)
	for _, file := range transaction.Files {
		if err := retryNativeReplace(nativeCandidate(transaction, file.New.Name), filepath.Join(transaction.Directory, file.New.Name), deadline); err != nil {
			return err
		}
	}
	return nil
}

func retryNativeReplace(source, target string, deadline time.Time) error {
	err := retryNativeAccess(deadline, func() error { return os.Rename(source, target) })
	if err != nil {
		return fmt.Errorf("cannot replace %s: %w", filepath.Base(target), err)
	}
	return nil
}

func retryNativeAccess(deadline time.Time, operation func() error) error {
	for {
		if err := operation(); err == nil || !retryableNativeReplace(err) || !time.Now().Before(deadline) {
			return err
		}
		time.Sleep(min(200*time.Millisecond, time.Until(deadline)))
	}
}

// A newly written executable can still be locked when Windows first maps it.
// Retry only failed starts and recheck the executable before each retry.
func startNativeCommand(directory string, file nativeFile, args []string, configure func(*exec.Cmd)) (*exec.Cmd, error) {
	var command *exec.Cmd
	err := retryNativeAccess(time.Now().Add(nativeStartWait), func() error {
		if command != nil {
			if err := verifyNativeFile(directory, file); err != nil {
				return err
			}
		}
		command = exec.Command(filepath.Join(directory, file.Name), args...)
		configure(command)
		return command.Start()
	})
	if err != nil {
		return nil, err
	}
	return command, nil
}

func (transaction nativeTransaction) startDesktop(updated bool, args, env []string) (*exec.Cmd, error) {
	for _, replacement := range transaction.Files {
		if replacement.New.Name == "TrueDown.exe" {
			file := replacement.Old
			if updated {
				file = replacement.New
			}
			return startNativeCommand(transaction.Directory, file, args, func(command *exec.Cmd) {
				configureHiddenProcess(command)
				command.Env = env
			})
		}
	}
	return nil, fmt.Errorf("native update has no desktop executable")
}

func restoreNativeFiles(transaction nativeTransaction) error {
	// Keep the backups while restoring, so an interrupted rollback is retryable.
	deadline := time.Now().Add(45 * time.Second)
	for _, file := range transaction.Files {
		if file.OldAbsent {
			target := filepath.Join(transaction.Directory, file.New.Name)
			if _, err := os.Lstat(target); os.IsNotExist(err) {
				continue
			}
			// Remove only the notice installed by this transaction, never an
			// unrelated file that appeared after the original snapshot.
			if err := verifyNativeFile(transaction.Directory, file.New); err != nil {
				return err
			}
			if err := os.Remove(target); err != nil {
				return err
			}
			continue
		}
		if verifyNativeFile(transaction.Directory, file.Old) == nil {
			continue
		}
		backup := nativeBackup(transaction, file.Old.Name)
		candidate := nativeCandidate(transaction, file.Old.Name)
		if err := copyVerifiedExecutable(backup, candidate, file.Old.SHA256, file.Old.Size); err != nil {
			return err
		}
		if err := retryNativeReplace(candidate, filepath.Join(transaction.Directory, file.Old.Name), deadline); err != nil {
			return err
		}
	}
	return nil
}

func runNativeTransaction(path string, recoverOnly bool) error {
	var transaction nativeTransaction
	if err := readNativeJSON(path, &transaction); err != nil {
		return err
	}
	if err := validateNativeTransaction(path, transaction); err != nil {
		return err
	}
	// Recovery needs the installation, journal and backups. A vanished stage
	// cannot prevent rollback or the commit of an already healthy replacement.
	for _, directory := range []string{transaction.Directory, filepath.Dir(path)} {
		if err := nativeDirectory(directory); err != nil {
			return err
		}
	}
	release, busy, err := nativeUpdateLock(transaction.Directory)
	if err != nil || busy {
		return err
	}
	defer release()
	markerPath := filepath.Join(transaction.Directory, nativeMarkerName)
	var marker nativeMarker
	if err := readNativeJSON(markerPath, &marker); err != nil {
		return err
	}
	if marker.SchemaVersion != 1 || marker.Transaction != path || marker.Token != transaction.Token ||
		marker.Helper != filepath.Join(filepath.Dir(path), "TrueDown-native-updater-"+transaction.Token+".exe") || normalizeSHA256(marker.SHA256) != marker.SHA256 {
		return fmt.Errorf("native update marker does not match its transaction")
	}
	digest, _, err := nativeHash(marker.Helper, maxExecutableBytes)
	if err != nil || digest != marker.SHA256 {
		return fmt.Errorf("native update helper failed its SHA-256 check")
	}
	openEvent, err := openNativeEvent(transaction.Token)
	if err != nil {
		return err
	}
	defer openEvent.close()
	// Windows may allow some replacements while the old shell still owns its
	// WebView and tray. Wait before touching any installed file or relaunching.
	if err := awaitNativeExit(transaction.Outgoing, 35*time.Second); err != nil {
		// Keep the marker and verified stage for recovery after the old shell exits.
		return err
	}
	// A committed health token survives helper interruption. Verify all new
	// files before finalizing; otherwise recovery always restores the old set.
	healthy := healthTokenMatches(transaction.HealthPath, transaction.Token)
	if healthy {
		for _, file := range transaction.Files {
			if err := verifyNativeFile(transaction.Directory, file.New); err != nil {
				healthy = false
				break
			}
		}
	}
	var updateErr error
	failure := "native update was interrupted"
	if !recoverOnly && !healthy {
		failure = "native update could not prepare the replacement files"
		updateErr = nativeDirectory(transaction.Stage)
		if updateErr == nil {
			updateErr = prepareNativeFiles(transaction)
		}
		if updateErr == nil {
			failure = "native update could not replace the installed files"
			updateErr = replaceNativeFiles(transaction)
		}
		if updateErr == nil {
			updateErr = launchAndAwaitHealth(transaction)
			switch {
			case errors.Is(updateErr, errReplacementStillRunning):
				return updateErr
			case errors.Is(updateErr, errReplacementStart):
				failure = errReplacementStart.Error()
			case errors.Is(updateErr, errReplacementExited):
				failure = errReplacementExited.Error()
			case errors.Is(updateErr, errReplacementTimeout):
				failure = errReplacementTimeout.Error()
			default:
				failure = "native update did not finish its startup health check"
			}
		}
		healthy = updateErr == nil
	}
	if !healthy {
		if err := restoreNativeFiles(transaction); err != nil {
			return fmt.Errorf("%v; native rollback: %w", updateErr, err)
		}
		if err := clearPendingUpdate(transaction.StatePath, transaction.Build, failure+"; restored the complete previous version; retry this build manually from Settings"); err != nil {
			return err
		}
	}
	// Commit before launching the rollback process: its first startup must not
	// delegate back to this recovery helper. The new healthy process already
	// owns configuration persistence; the helper never overwrites its settings.
	if err := os.Remove(markerPath); err != nil {
		return err
	}
	for _, file := range transaction.Files {
		_ = os.Remove(nativeCandidate(transaction, file.New.Name))
	}
	removeNativeStage(transaction.Stage)
	_ = os.Remove(path)
	_ = os.Remove(transaction.HealthPath)
	openRequested := openEvent.requested() || (recoverOnly && os.Getenv("TRUEDOWN_UPDATE_OPEN") == "1")
	if !healthy || recoverOnly || openRequested {
		args := transaction.Arguments
		if openRequested && args[0] == "--background" {
			args = args[1:]
		}
		command, err := transaction.startDesktop(healthy, args, withoutUpdateEnvironment(os.Environ()))
		if err != nil {
			return err
		}
		_ = command.Process.Release()
	}
	return updateErr
}

func withoutUpdateEnvironment(env []string) []string {
	result := make([]string, 0, len(env))
	for _, value := range env {
		name := strings.SplitN(value, "=", 2)[0]
		if strings.EqualFold(name, updateHealthFileEnv) || strings.EqualFold(name, updateHealthTokenEnv) || strings.EqualFold(name, nativeBypassEnv) || strings.EqualFold(name, "TRUEDOWN_UPDATE_EXPECTED_BUILD") || strings.EqualFold(name, "TRUEDOWN_UPDATE_OPEN") {
			continue
		}
		result = append(result, value)
	}
	return result
}
