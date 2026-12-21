package lantransfer

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"truedown/internal/downloader"
)

func TestMoveLocalWaitsForDeliveryAndPreservesConfirmedReceipt(t *testing.T) {
	s := &Service{
		settings: Settings{Mode: ModeLocal},
		stateDir: t.TempDir(),
		wake:     make(chan struct{}, 1),
		acceptLocal: func(context.Context, string, []downloader.BrowserImportItem, bool) error {
			return nil
		},
		inflight:     "in-flight",
		deliveryDone: make(chan struct{}),
	}
	s.jobs[0].JobStatus = JobStatus{ID: "in-flight", State: "pending"}
	s.jobs[1].JobStatus = JobStatus{ID: "still-pending", State: "pending"}
	ids := []string{"in-flight", "still-pending"}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if moved, err := s.MoveLocal(ctx, ids); moved != 0 || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("in-flight result: moved=%d err=%v", moved, err)
	}
	// The remote receipt arrived, but its outbox write is still pending.
	s.jobs[0].received = true
	close(s.deliveryDone)
	s.deliveryDone, s.inflight = nil, ""
	if moved, err := s.MoveLocal(context.Background(), ids); moved != 1 || err != nil {
		t.Fatalf("settled result: moved=%d err=%v", moved, err)
	}
	view := s.Snapshot()
	if view.Pending != 0 || s.jobs[1].State != "movingLocal" || !s.jobs[0].received {
		t.Fatalf("unexpected state: %+v", view.Jobs)
	}
}

func TestOpenReclaimsLegacyLocalQueueReceipts(t *testing.T) {
	root := t.TempDir()
	fixture := &Service{stateDir: filepath.Join(root, "lan-outbox")}
	for index, state := range []string{"queuedLocal", "received"} {
		entry := job{JobStatus: JobStatus{ID: state, State: state}}
		if err := fixture.saveJob(index, entry); err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(root, root, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if view := s.Snapshot(); len(view.Jobs) != 1 || view.Jobs[0].State != "received" {
		t.Fatalf("unexpected jobs: %+v", view.Jobs)
	}
	if s.jobs[0].ID != "" {
		t.Fatal("legacy local receipt still occupies an outbox slot")
	}
}
