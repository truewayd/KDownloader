package systemupdate

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMetadataTransientRetryBudget(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch attempts.Add(1) {
		case 1:
			w.WriteHeader(http.StatusServiceUnavailable)
		case 2:
			w.Header().Set("Content-Length", "10")
			_, _ = io.WriteString(w, "short")
		default:
			_, _ = io.WriteString(w, "complete")
		}
	}))
	defer server.Close()
	m := &Manager{client: server.Client(), allowInsecureLoopback: true}
	data, err := m.fetch(context.Background(), server.URL, 64)
	if err != nil || string(data) != "complete" || attempts.Load() != 3 {
		t.Fatalf("transient failure: %q, %v after %d requests", data, err, attempts.Load())
	}
	for _, status := range []metadataStatus{{400, ""}, {403, ""}, {404, ""}, {429, "45"}, {503, "invalid"}} {
		if _, retry := metadataRetry(status, 0); retry {
			t.Fatalf("retried %v", status)
		}
	}
	if delay, retry := metadataRetry(metadataStatus{429, "2"}, 0); !retry || delay != 2*time.Second {
		t.Fatalf("ignored server delay: %v %v", delay, retry)
	}
	if err := requestError(&url.Error{Op: "Get", URL: "https://example.invalid/?signature=private", Err: io.ErrUnexpectedEOF}); err != io.ErrUnexpectedEOF {
		t.Fatal("request diagnostics included a redirect URL")
	}
}

func TestMetadataRetryStopsOnCancellation(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "5")
		w.WriteHeader(http.StatusTooManyRequests)
		started <- struct{}{}
	}))
	defer server.Close()
	m := &Manager{client: server.Client(), allowInsecureLoopback: true}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := m.fetch(ctx, server.URL, 64)
		result <- err
	}()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("no metadata request")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) || calls.Load() != 1 {
			t.Fatal("cancellation retried a request", calls.Load(), err)
		}
	case <-time.After(time.Second):
		t.Fatal("retry wait ignored cancellation")
	}
}

func TestAssetTimeoutMeasuresStallsInsteadOfTotalTime(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") != "identity" {
			t.Error("update requested a transformed stream")
		}
		w.(http.Flusher).Flush()
		if r.URL.Path == "/stall" {
			<-r.Context().Done()
			return
		}
		for range 10 {
			_, _ = io.WriteString(w, "x")
			w.(http.Flusher).Flush()
			time.Sleep(70 * time.Millisecond)
		}
	}))
	defer server.Close()
	m := &Manager{client: server.Client(), allowInsecureLoopback: true}
	for _, path := range []string{"/slow", "/stall"} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		request, _ := m.newRequest(ctx, server.URL+path)
		response, err := m.openAsset(request, 400*time.Millisecond)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		data, err := io.ReadAll(response.Body)
		response.Body.Close()
		if path == "/slow" && (err != nil || string(data) != strings.Repeat("x", 10)) {
			t.Fatalf("active stream timed out: %q %v", data, err)
		}
		if path == "/stall" && (err == nil || ctx.Err() != nil) {
			t.Fatalf("stalled stream did not stop at idle timeout: %v", err)
		}
		cancel()
	}
}
