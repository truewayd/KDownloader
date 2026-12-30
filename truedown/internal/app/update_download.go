package app

import (
	"context"
	"fmt"
	"net/http"
	"net/url"

	"truedown/internal/downloader"
	"truedown/internal/systemupdate"
)

func (host *managerHost) proxyForRequest(request *http.Request) (*url.URL, error) {
	host.mu.RLock()
	current := host.current
	host.mu.RUnlock()
	if current == nil {
		return nil, fmt.Errorf("download engine is unavailable")
	}
	return current.manager.ProxyForRequest(request)
}

func (host *managerHost) downloadUpdate(ctx context.Context, url, name, directory string, maximum int64, progress func(systemupdate.DownloadProgress)) (string, error) {
	// Keep this manager's store alive until completion/cancellation is persisted.
	// Engine exit is observed by DownloadUpdate before recovery acquires this gate.
	host.switchMu.Lock()
	defer host.switchMu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	host.mu.RLock()
	current := host.current
	host.mu.RUnlock()
	if current == nil {
		return "", fmt.Errorf("download engine is unavailable")
	}
	return current.manager.DownloadUpdate(ctx, url, name, directory, maximum, downloader.Aria2Opts{
		Connections: 4, MaxTries: 3, RetryWait: 3, ProxyMode: "none",
	}, func(task downloader.TaskSnapshot) {
		progress(systemupdate.DownloadProgress{TaskID: task.ID, Status: string(task.Status),
			CompletedLength: task.CompletedLength, TotalLength: task.TotalLength, DownloadSpeed: task.DownloadSpeed})
	})
}

func (host *managerHost) cleanupUpdateDownload(directory, name, digest string, size int64) error {
	host.switchMu.Lock()
	defer host.switchMu.Unlock()
	host.mu.RLock()
	current := host.current
	host.mu.RUnlock()
	if current == nil {
		return fmt.Errorf("download engine is unavailable")
	}
	return current.manager.CleanupUpdateDownloads(directory, name, digest, size)
}

// A queued download may stay paused longer than an HTTP or native IPC deadline.
// Admission is acknowledged immediately; the process owns the operation lifetime.
func (controller *engineController) StartUpdate(operation string) (systemupdate.Snapshot, error) {
	snapshot := controller.updates.Snapshot()
	if operation != "truedown" && operation != "next-engine" {
		return snapshot, fmt.Errorf("invalid update operation")
	}
	if operation == "truedown" && !snapshot.TrueDown.Supported {
		return snapshot, fmt.Errorf("program updates are unavailable")
	}
	if operation == "next-engine" && !snapshot.Engine.AutoUpdateSupported {
		return snapshot, fmt.Errorf("NEXT installation is unavailable")
	}
	controller.mu.Lock()
	if err := controller.updateContext.Err(); err != nil {
		controller.mu.Unlock()
		return snapshot, err
	}
	if controller.requestedUpdate != "" || controller.phase != "" || snapshot.Busy != "" {
		controller.mu.Unlock()
		return snapshot, fmt.Errorf("an update operation is already running")
	}
	controller.requestedUpdate = operation
	controller.updateWorkers.Add(1)
	if operation == "next-engine" {
		controller.lastError = ""
		snapshot.Engine.Error = ""
	} else {
		snapshot.TrueDown.Error = ""
	}
	controller.mu.Unlock()
	snapshot.Busy, snapshot.Error = operation, ""
	go func() {
		defer controller.updateWorkers.Done()
		// Each operation persists its own result. A program failure must never
		// overwrite the last engine result or schedule an engine retry.
		if operation == "truedown" {
			_, _ = controller.UpdateTrueDown(controller.updateContext)
		} else {
			_, _ = controller.InstallNext(controller.updateContext)
		}
		controller.mu.Lock()
		controller.requestedUpdate = ""
		controller.mu.Unlock()
	}()
	return snapshot, nil
}

func (controller *engineController) waitUpdates() {
	// Cancellation precedes this barrier, so no new worker can be admitted.
	controller.mu.Lock()
	controller.mu.Unlock()
	controller.updateWorkers.Wait()
}
