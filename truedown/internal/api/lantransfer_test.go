package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"truedown/internal/lantransfer"
)

func TestLANModeRoutesExternalTasksToDurableOutbox(t *testing.T) {
	_, manager := testHandler(t)
	t.Cleanup(manager.Stop)
	root := t.TempDir()
	mux := http.NewServeMux()
	open := func() *lantransfer.Service {
		t.Helper()
		relay, err := lantransfer.Open(root, root, mux)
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
