package downloader

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStartupRetiresOnlyInterruptedLocalUpdateTransfers(t *testing.T) {
	root := t.TempDir()
	database := filepath.Join(root, "records.db")
	m, err := NewManager("unused", root, filepath.Join(root, "seed.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	statuses := []Status{StatusQueued, StatusDownloading, StatusPaused, StatusDone, StatusPaused, StatusPaused}
	var tasks []*Task
	for i, status := range statuses {
		link := fmt.Sprintf("http://127.0.0.1:1234/update/%064x", i)
		name := fmt.Sprintf("test-%d.exe", i)
		var task *Task
		if i == 5 {
			task, _, err = m.addTaskWithModule(link, name, root, nil, "", 0, Aria2Opts{}, "")
		} else {
			if i == 4 {
				link = "https://example.com/update/module"
			}
			task, _, err = m.addUpdateTask(link, name, root, Aria2Opts{})
		}
		if err != nil {
			t.Fatal(err)
		}
		task.Status = status
		task.Revision += 100
		tasks = append(tasks, task)
	}
	store, err := openRecordStore(database)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.InsertBatch(tasks); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	payload := filepath.Join(tasks[2].Folder, tasks[2].OutputName)
	if err := os.MkdirAll(tasks[2].Folder, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(payload, []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	m.Stop()
	for range 2 {
		loaded, err := NewManager("unused", root, database)
		if err != nil {
			t.Fatal(err)
		}
		for i, task := range tasks {
			want := statuses[i]
			if i < 3 {
				want = StatusError
			}
			got, found := loaded.GetTask(task.ID)
			if !found || got.Status != want || (i < 3 && !strings.Contains(got.Error, "Settings")) {
				loaded.Stop()
				t.Fatalf("task %d: restored unexpected state, want %s", i, want)
			}
		}
		loaded.Stop()
	}
	if data, err := os.ReadFile(payload); err != nil || string(data) != "partial" {
		t.Fatal("interrupted payload changed", err)
	}
}

func TestUpdateWaitEndsOnRemovalCancellationOrEngineExit(t *testing.T) {
	for _, reason := range []string{"removed", "canceled", "exited"} {
		t.Run(reason, func(t *testing.T) {
			root := t.TempDir()
			m, err := NewManager("unused", filepath.Join(root, "downloads"), filepath.Join(root, "records.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer m.Stop()
			m.rpc = &fakeAriaRPC{}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			finished := make(chan error, 1)
			go func() {
				_, err := m.DownloadUpdate(ctx, "http://127.0.0.1/update/fixture", "update.zip", root, 64, Aria2Opts{})
				finished <- err
			}()
			deadline := time.Now().Add(2 * time.Second)
			for len(m.ListTasks()) == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			tasks := m.ListTasks()
			if len(tasks) != 1 {
				t.Fatal("update task was not created")
			}
			if !tasks[0].UpdateDownload || !m.snapshotTask(tasks[0]).UpdateDownload {
				t.Fatal("update purpose missing from task or public snapshot")
			}
			switch reason {
			case "removed":
				if result := m.RemoveTasks([]int64{tasks[0].ID}); len(result.Failed) != 0 {
					t.Fatal(result)
				}
			case "canceled":
				cancel()
			case "exited":
				m.engineExited.Store(true)
			}
			select {
			case err := <-finished:
				if err == nil || !strings.Contains(err.Error(), reason) {
					t.Fatalf("%s: %v", reason, err)
				}
				if reason != "removed" {
					m.applyStatuses([]ariaStatus{{GID: tasks[0].GID, Status: "paused"}})
					state, exists := m.GetTask(tasks[0].ID)
					if !exists || state.Status != StatusError {
						t.Fatal("interrupted update blocks the idle queue", state)
					}
				}
			case <-time.After(2 * time.Second):
				t.Fatal("update waiter remained stuck")
			}
		})
	}
}

func TestUpdatePurposePersistsWithoutClassifyingOrdinaryPackages(t *testing.T) {
	root := t.TempDir()
	m, err := NewManager("unused", root, filepath.Join(root, "records.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	update, _, err := m.addUpdateTask("http://127.0.0.1/update/fixture", "update.zip", root, Aria2Opts{})
	if err != nil {
		t.Fatal(err)
	}
	ordinary, _, err := m.addTaskWithModule("https://example.com/update.zip", "update.zip", root, nil, "", 0, Aria2Opts{}, "")
	if err != nil {
		t.Fatal(err)
	}
	store, err := openRecordStore(filepath.Join(root, "persisted.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.InsertBatch([]*Task{update, ordinary}); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = openRecordStore(filepath.Join(root, "persisted.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	tasks, err := store.LoadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 2 || !tasks[0].UpdateDownload || tasks[1].UpdateDownload {
		t.Fatalf("wrong restored purposes: %+v", tasks)
	}
	data, err := json.Marshal(m.snapshotTask(tasks[0]))
	if err != nil || !strings.Contains(string(data), `"updateDownload":true`) {
		t.Fatalf("missing public purpose: %s, %v", data, err)
	}
}

func TestUpdateObserverTracksOwnedTaskAndPause(t *testing.T) {
	root := t.TempDir()
	m, err := NewManager("unused", filepath.Join(root, "downloads"), filepath.Join(root, "records.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	m.rpc = &fakeAriaRPC{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	observed := make(chan TaskSnapshot, 16)
	finished := make(chan error, 1)
	go func() {
		_, err := m.DownloadUpdate(ctx, "http://127.0.0.1/update/fixture", "update.zip", root, 1024, Aria2Opts{}, func(task TaskSnapshot) {
			select {
			case observed <- task:
			default:
			}
		})
		finished <- err
	}()
	var id int64
	select {
	case task := <-observed:
		id = task.ID
	case <-time.After(2 * time.Second):
		t.Fatal("no initial update progress")
	}
	for _, status := range []Status{StatusDownloading, StatusPaused} {
		if err := m.setTask(id, func(task *Task) {
			task.Status, task.CompletedLength, task.TotalLength, task.DownloadSpeed = status, 256, 1024, 64
		}); err != nil {
			t.Fatal(err)
		}
		deadline := time.After(2 * time.Second)
	waitStatus:
		for {
			select {
			case task := <-observed:
				if task.Status != status {
					continue
				}
				if task.ID != id || task.CompletedLength != 256 || task.TotalLength != 1024 || task.DownloadSpeed != 64 {
					t.Fatalf("wrong progress: %+v", task)
				}
				break waitStatus
			case <-deadline:
				t.Fatalf("missing %s progress", status)
			}
		}
	}
	cancel()
	select {
	case err := <-finished:
		if err == nil {
			t.Fatal("cancellation reported success")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("observer prevented cancellation")
	}
}
