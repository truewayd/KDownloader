package downloader

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

const (
	transferPending = "pending"
	transferResume  = "resume"
	transferRestart = "restart"
	transferRecheck = "recheck"
)

func (m *Manager) usesNativeHTTPState() bool {
	return m.aria2Next && aria2NextVersionAtLeast(m.aria2NextVersion, 2, 8, 2)
}

// Native range checkpoints belong to the GID, URL and output together.
// Retiring a terminal RPC result frees the GID without changing its identity.
func (m *Manager) keepHTTPRetryGID(task *Task) bool {
	var identity requestIdentity
	return m.usesNativeHTTPState() && !m.usesNext3() && task.Status == StatusError &&
		retryTransferState(task) != transferRestart &&
		json.Unmarshal([]byte(task.RequestJSON), &identity) == nil && identity.BitTorrent == nil
}

func (m *Manager) retryTransferState(task *Task) string {
	if isMediaTask(task) {
		return transferResume
	}
	var identity requestIdentity
	if m.usesNext3() && task.Status == StatusError && !m.isArtifactTask(task) &&
		json.Unmarshal([]byte(task.RequestJSON), &identity) == nil && identity.BitTorrent == nil {
		// NEXT 3.1.1 retains removed transfers, but retiring a failed HTTP
		// result still drops its checkpoint. Restart only the owned output.
		return transferRestart
	}
	return retryTransferState(task)
}

func retryTransferState(task *Task) string {
	var identity requestIdentity
	if json.Unmarshal([]byte(task.RequestJSON), &identity) == nil && identity.BitTorrent != nil {
		return task.TransferState
	}
	if task.TransferState == transferRestart || requiresCleanHTTPRestart(task.Error) {
		return transferRestart
	}
	if task.TransferState == transferRecheck {
		return transferResume
	}
	return task.TransferState
}

// The caller holds opMu. Persist ownership before aria2 can open an output;
// only an unstarted task may choose another name when a foreign file appears.
func (m *Manager) prepareHTTPOutput(id int64, recheck bool) (*Task, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	task := m.tasks[id]
	if task == nil {
		return nil, fmt.Errorf("task %d not found", id)
	}
	proposed := cloneTask(task)
	if proposed.OutputName == "" {
		name := sanitizeModulePathComponent(task.Name)
		if name == "" {
			name = "download"
		}
		proposed.OutputName = m.resolveOutputNameLocked(task.Folder, name, task.ID)
		if proposed.OutputName == "" {
			return nil, fmt.Errorf("no available output name for %q", name)
		}
	}
	if proposed.TransferState == transferPending && !outputNameAvailable(proposed.Folder, proposed.OutputName) {
		proposed.OutputName = m.resolveOutputNameLocked(task.Folder, task.Name, task.ID)
		if proposed.OutputName == "" {
			return nil, fmt.Errorf("no available output name for %q", task.Name)
		}
	}
	if owner, exists := m.conflictingOutputOwnerLocked(proposed.Folder, proposed.OutputName, id); exists {
		return nil, fmt.Errorf("output belongs to task %d; refusing to overwrite it", owner)
	}
	output, control, err := inspectHTTPOutput(proposed)
	if err != nil {
		return nil, err
	}
	// A sparse or preallocated file's length says nothing about which pieces
	// arrived. Legacy aria2 needs its control file; NEXT's curl engine owns
	// range checkpoints in state-dir. NEXT 3 gets continue=false to reject
	// prefix adoption when its checkpoint is missing.
	if !recheck && !m.usesNativeHTTPState() && output != control {
		if err := removePartialFilesChecked(proposed, "", func(root *os.Root) error {
			return m.checkPhysicalOutputOwnershipLocked(proposed, root)
		}); err != nil {
			return nil, fmt.Errorf("restart incomplete download without valid resume files: %w", err)
		}
	}
	proposed.TransferState = transferResume
	proposed.Revision = m.revision + 1
	proposed.UpdatedAt = task.UpdatedAt
	if err := m.store.Update(proposed); err != nil {
		return nil, fmt.Errorf("persist download output ownership: %w", err)
	}
	m.revision = proposed.Revision
	m.replaceTaskLocked(task, proposed)
	return cloneTask(task), nil
}

func inspectHTTPOutput(task *Task) (bool, bool, error) {
	if task.OutputName == "" || filepath.Base(task.OutputName) != task.OutputName || task.OutputName == "." || task.OutputName == ".." {
		return false, false, fmt.Errorf("invalid HTTP output name")
	}
	var exists [2]bool
	for i, suffix := range []string{"", ".aria2"} {
		info, err := os.Lstat(filepath.Join(task.Folder, task.OutputName+suffix))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return false, false, fmt.Errorf("inspect download output: %w", err)
		}
		if !info.Mode().IsRegular() {
			return false, false, fmt.Errorf("download output must be a regular file: %s", task.OutputName+suffix)
		}
		exists[i] = true
	}
	return exists[0], exists[1], nil
}

func (m *Manager) removeOwnedPartialFiles(task *Task, path string) error {
	return m.cleanupOwnedOutput(task, path, removePartial)
}

func (m *Manager) cleanupOwnedOutput(task *Task, path string, mode cleanupMode) error {
	if task == nil {
		return fmt.Errorf("missing task metadata for partial-file cleanup")
	}
	if task.RequestJSON != "" {
		var identity requestIdentity
		if err := json.Unmarshal([]byte(task.RequestJSON), &identity); err != nil {
			return fmt.Errorf("invalid task identity; refusing partial-file cleanup")
		}
		// Torrent payloads remain engine-owned, including single-file torrents.
		if identity.BitTorrent != nil {
			return nil
		}
	}
	name := task.OutputName
	if name == "" && path != "" {
		name = filepath.Base(path)
	}
	m.mu.RLock()
	owner, exists := m.conflictingOutputOwnerLocked(task.Folder, name, task.ID)
	m.mu.RUnlock()
	if exists {
		return fmt.Errorf("partial output belongs to task %d", owner)
	}
	inspection := *task
	inspection.OutputName = name
	if _, _, err := inspectHTTPOutput(&inspection); err != nil {
		return err
	}
	return cleanupPartialFiles(task, path, func(root *os.Root) error {
		m.mu.RLock()
		defer m.mu.RUnlock()
		return m.checkPhysicalOutputOwnershipLocked(&inspection, root)
	}, mode)
}
