package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"truedown/internal/downloader"
	"truedown/internal/lantransfer"
)

func TestLANModeRoutesExternalTasksToDurableOutbox(t *testing.T) {
	_, manager := testHandler(t)
	t.Cleanup(manager.Stop)
	root := t.TempDir()
	mux := http.NewServeMux()
	open := func() *lantransfer.Service {
		t.Helper()
		relay, err := lantransfer.Open(root, root, mux, manager.AcceptReclaimedLANImport)
		if err != nil {
			t.Fatal(err)
		}
		return relay
	}
	relay := open()
	peer := strings.Repeat("a", 64)
	if err := relay.SetSettings(lantransfer.Settings{Mode: lantransfer.ModeSend, PeerID: peer, Address: "169.254.255.254"}); err != nil {
		relay.Close()
		t.Fatal(err)
	}
	RegisterWithLAN(mux, manager, nil, relay)
	openRelay := true
	defer func() {
		if openRelay {
			relay.Close()
		}
	}()
	for _, tc := range []struct{ path, body, response string }{
		{"/add", `[{"link":"https://example.test/browser"}]`, "OK"},
		{"/start-headless-download", `{"downloadSource":{"type":"http","link":"https://example.test/extension"},"startDownload":true}`, "OK FORWARD "},
	} {
		var id string
		for range 2 {
			req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			res := httptest.NewRecorder()
			mux.ServeHTTP(res, req)
			assigned := res.Header().Get("X-TrueDown-Assignment")
			if res.Code != http.StatusAccepted || !strings.HasPrefix(res.Body.String(), tc.response) ||
				(tc.path == "/add" && res.Body.String() != "OK") || assigned == "" || (id != "" && assigned != id) {
				t.Fatalf("%s status=%d body=%s assignment=%q", tc.path, res.Code, res.Body, assigned)
			}
			id = assigned
		}
	}
	relay.Close()
	openRelay = false
	reopened := open()
	defer reopened.Close()
	snapshot := reopened.Snapshot()
	if snapshot.Pending != 2 || len(manager.ListTasks()) != 0 || snapshot.Mode != lantransfer.ModeSend {
		t.Fatalf("unexpected durable routing: pending=%d mode=%s local tasks=%d", snapshot.Pending, snapshot.Mode, len(manager.ListTasks()))
	}
}

func TestLANPendingAssignmentMovesToLocalAfterForwardingStops(t *testing.T) {
	_, manager := testHandler(t)
	t.Cleanup(manager.Stop)
	mux := http.NewServeMux()
	root := t.TempDir()
	relay, err := lantransfer.Open(root, root, mux, func(context.Context, string, []downloader.BrowserImportItem, bool) error {
		return downloader.ErrBrowserImportBusy
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if relay != nil {
			relay.Close()
		}
	}()
	RegisterWithLAN(mux, manager, nil, relay)
	send := lantransfer.Settings{Mode: lantransfer.ModeSend, PeerID: strings.Repeat("a", 64), Address: "169.254.255.254"}
	if err := relay.SetSettings(send); err != nil {
		t.Fatal(err)
	}
	items := []downloader.BrowserImportItem{{Link: "https://example.test/reclaimed", Name: "reclaimed.bin"}}
	offered, id, err := relay.Offer(items, true, func() error { return manager.ValidateLANImport(items, true) })
	if !offered || err != nil {
		t.Fatalf("offer=%t err=%v", offered, err)
	}
	move := func() int {
		body, _ := json.Marshal(map[string][]string{"ids": {id}})
		req := httptest.NewRequest(http.MethodPost, "/settings/lan-transfer/move-local", strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		return res.Code
	}
	if status := move(); status != http.StatusConflict {
		t.Fatalf("move while forwarding returned %d", status)
	}
	if err := relay.SetSettings(lantransfer.Settings{Mode: lantransfer.ModeLocal}); err != nil {
		t.Fatal(err)
	}
	if len(manager.ListTasks()) != 0 || relay.Snapshot().Pending != 1 {
		t.Fatal("turning off forwarding moved the assignment without confirmation")
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		status := move()
		if status == http.StatusAccepted {
			break
		}
		if status != http.StatusConflict || time.Now().After(deadline) {
			t.Fatalf("move returned %d", status)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if jobs := relay.Snapshot().Jobs; len(jobs) != 1 || jobs[0].State != "movingLocal" || len(manager.ListTasks()) != 0 {
		t.Fatal("the move must remain pending while the local inbox is busy")
	}
	relay.Close()
	mux = http.NewServeMux()
	relay, err = lantransfer.Open(root, root, mux, manager.AcceptReclaimedLANImport)
	if err != nil {
		t.Fatal(err)
	}
	RegisterWithLAN(mux, manager, nil, relay)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		jobs, tasks := relay.Snapshot().Jobs, manager.ListTasks()
		if len(jobs) == 0 && len(tasks) == 1 {
			if tasks[0].Status != downloader.StatusPaused {
				t.Fatalf("local task status=%s", tasks[0].Status)
			}
			if status := move(); status != http.StatusAccepted {
				t.Fatalf("move retry returned %d", status)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("local assignment did not appear in the task list")
}
