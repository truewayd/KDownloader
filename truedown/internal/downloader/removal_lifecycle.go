package downloader

import "fmt"

func removalGIDs(task *Task) []string {
	var gids []string
	for _, gid := range []string{task.GID, task.PreviousGID} {
		if gid != "" && (len(gids) == 0 || gids[0] != gid) {
			gids = append(gids, gid)
		}
	}
	return gids
}

// A failed retry can leave the previous writer alive even when its new GID
// does not exist. Stop every generation before touching bytes or its record.
func (m *Manager) stopRemovalWriters(task *Task, inspectCurrent bool) (string, cleanupMode, []string, error) {
	gids := removalGIDs(task)
	for _, gid := range gids {
		if m.artifacts != nil {
			if err := m.artifacts.retire(gid); err != nil {
				return "", keepOutput, nil, err
			}
		}
	}
	inspect := inspectCurrent || task.PreviousGID != ""
	if m.rpc == nil {
		if inspect {
			return "", keepOutput, nil, fmt.Errorf("aria2 is not running")
		}
		return "", keepOutput, gids, nil
	}
	if !inspect {
		return "", keepOutput, gids, nil
	}
	path, partial, uncertain := "", false, false
	complete := task.Status == StatusDone
	preserved := make(map[string]bool)
	for _, gid := range gids {
		state, err := m.rpc.status(gid)
		if isGIDNotFound(err) {
			uncertain = true
			continue
		}
		if err != nil {
			return "", keepOutput, nil, fmt.Errorf("inspect engine task %s: %w", gid, err)
		}
		original := state
		if state.Status == "active" || state.Status == "waiting" || state.Status == "paused" {
			if err := m.rpc.forceRemove(gid); err != nil {
				if isGIDNotFound(err) {
					uncertain = true
					continue
				}
				return "", keepOutput, nil, fmt.Errorf("stop engine task %s: %w", gid, err)
			}
			state, err = waitForAriaStop(m.rpc, gid)
			if err != nil {
				return "", keepOutput, nil, err
			}
		}
		switch state.Status {
		case "missing":
			uncertain = true
		case "complete", "error":
			complete = complete || state.Status == "complete"
			uncertain = true
			preserved[gid] = true
		case "removed":
			partial = true
		default:
			return "", keepOutput, nil, fmt.Errorf("unexpected aria2 status %q for %s", state.Status, gid)
		}
		if state.Status == "removed" || state.Status == "error" {
			candidate := ""
			if len(state.Files) > 0 {
				candidate = state.Files[0].Path
			} else if len(original.Files) > 0 {
				candidate = original.Files[0].Path
			}
			if candidate != "" {
				if path != "" && !samePathName(path, candidate) {
					return "", keepOutput, nil, fmt.Errorf("download generations disagree on output path")
				}
				path = candidate
			}
		}
	}
	// Retain completed/error evidence until every non-preserving result is
	// retired. A failed removal or restart must not authorize later deletion.
	var retirement []string
	for _, gid := range gids {
		if !preserved[gid] {
			retirement = append(retirement, gid)
		}
	}
	for _, gid := range gids {
		if preserved[gid] {
			retirement = append(retirement, gid)
		}
	}
	mode := keepOutput
	if !complete && !uncertain && partial {
		mode = removePartial
	} else if !complete && uncertain && inspectCurrent && m.canCheckResumeMap(task) {
		mode = requireIncompleteMap
	}
	return path, mode, retirement, nil
}

type cleanupMode uint8

const (
	keepOutput cleanupMode = iota
	removePartial
	requireIncompleteMap
)

func (m *Manager) canCheckResumeMap(task *Task) bool {
	return !m.usesNativeHTTPState() && (task.TransferState == transferResume || task.TransferState == transferRestart) &&
		task.OutputName != "" && task.readRequestKind() == requestKindHTTP && !isMediaTask(task) && !m.isArtifactTask(task)
}
