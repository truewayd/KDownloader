package lantransfer

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"truedown/internal/downloader"
)

func TestLANAddressMustBeOnLinkAndBelongToAnotherDevice(t *testing.T) {
	networks := []netip.Prefix{netip.MustParsePrefix("192.168.1.10/24"), netip.MustParsePrefix("192.168.1.11/24")}
	for _, address := range []string{"192.168.1.10", "192.168.1.11", "192.168.2.20", "127.0.0.1", "1.1.1.1"} {
		if onLAN(address, networks) {
			t.Errorf("accepted %s as another device on the local subnet", address)
		}
	}
	if !onLAN("192.168.1.20", networks) {
		t.Error("rejected another device on the local subnet")
	}
}

func TestPairedTLSDeliveryRequiresMatchingReceipt(t *testing.T) {
	root := t.TempDir()
	sender, err := loadIdentity(filepath.Join(root, "sender.json"))
	if err != nil {
		t.Fatal(err)
	}
	receiver, err := loadIdentity(filepath.Join(root, "receiver.json"))
	if err != nil {
		t.Fatal(err)
	}
	var received atomic.Int32
	var wrongReceipt atomic.Bool
	const id = "00000000000000000000000000000001"
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		var payload Assignment
		if r.URL.Path != ImportPath || r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&payload) != nil ||
			payload.ID != id || !payload.Paused || len(payload.Items) != 1 ||
			payload.Items[0].Headers["Cookie"] != "fixture=yes" {
			t.Error("receiver did not get the original assignment")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if wrongReceipt.Load() {
			payload.ID = "different"
		}
		_ = json.NewEncoder(w).Encode(Receipt{ID: payload.ID, Accepted: true})
	}))
	server.TLS = &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{receiver.certificate},
		ClientAuth:       tls.RequireAnyClientCert,
		VerifyConnection: func(state tls.ConnectionState) error { return verifyPeer(state, sender.id) },
	}
	server.StartTLS()
	defer server.Close()
	target := strings.TrimPrefix(server.URL, "https://")
	payload, err := json.Marshal(Assignment{ID: id, Paused: true, Items: []downloader.BrowserImportItem{
		{Link: "https://example.test/file", Headers: map[string]string{"Cookie": "fixture=yes"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	entry := job{JobStatus: JobStatus{ID: id}, Payload: payload}
	service := &Service{identity: sender}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if state, _ := service.deliverHTTPS(ctx, target, sender.id, entry); state != "pending" || received.Load() != 0 {
		t.Fatalf("sent data to a mismatched receiver: state=%s requests=%d", state, received.Load())
	}
	unpaired := Service{identity: receiver}
	if state, _ := unpaired.deliverHTTPS(ctx, target, receiver.id, entry); state != "pending" || received.Load() != 0 {
		t.Fatalf("receiver accepted an unpaired sender: state=%s requests=%d", state, received.Load())
	}
	wrongReceipt.Store(true)
	if state, reason := service.deliverHTTPS(ctx, target, receiver.id, entry); state != "pending" || reason != "receipt" {
		t.Fatalf("accepted mismatched receipt: state=%s reason=%s", state, reason)
	}
	wrongReceipt.Store(false)
	if state, reason := service.deliverHTTPS(ctx, target, receiver.id, entry); state != "received" {
		t.Fatalf("matching receipt did not settle delivery: state=%s reason=%s", state, reason)
	}
}
