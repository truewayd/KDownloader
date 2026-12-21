package lantransfer

import (
	"context"
	"errors"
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
