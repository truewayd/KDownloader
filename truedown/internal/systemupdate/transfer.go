package systemupdate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"syscall"
	"time"
)

const assetIdleTimeout = 45 * time.Second

type metadataStatus struct {
	code       int
	retryAfter string
}

func (s metadataStatus) Error() string { return fmt.Sprintf("server returned HTTP %d", s.code) }

// A redirected release URL can contain a temporary download signature.
func requestError(err error) error {
	var target *url.Error
	if errors.As(err, &target) {
		return target.Err
	}
	return err
}

func metadataRetry(err error, attempt int) (time.Duration, bool) {
	delay := (300 * time.Millisecond) << attempt
	var status metadataStatus
	if errors.As(err, &status) {
		switch status.code {
		case 408, 429, 500, 502, 503, 504:
		default:
			return 0, false
		}
		if status.retryAfter != "" {
			if seconds, err := strconv.ParseUint(status.retryAfter, 10, 32); err == nil {
				delay = max(delay, time.Duration(seconds)*time.Second)
			} else if at, err := http.ParseTime(status.retryAfter); err == nil {
				delay = max(delay, time.Until(at))
			} else {
				return 0, false
			}
		}
		return delay, delay <= 5*time.Second
	}
	var network net.Error
	return delay, errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) ||
		(errors.As(err, &network) && network.Timeout())
}

// Slow, rate-limited downloads can take minutes. Give each upstream request a
// bounded lifetime and refresh the stall timer only when bytes actually arrive.
func (m *Manager) openAsset(request *http.Request, idle time.Duration) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(request.Context(), 30*time.Minute)
	timer := time.AfterFunc(idle, cancel)
	request.Header.Set("Accept-Encoding", "identity")
	response, err := m.client.Do(request.WithContext(ctx))
	if err != nil {
		timer.Stop()
		cancel()
		return nil, err
	}
	timer.Reset(idle)
	response.Body = &assetBody{response.Body, timer, idle, cancel}
	return response, nil
}

type assetBody struct {
	io.ReadCloser
	timer  *time.Timer
	idle   time.Duration
	cancel context.CancelFunc
}

func (b *assetBody) Read(data []byte) (int, error) {
	n, err := b.ReadCloser.Read(data)
	if n > 0 {
		b.timer.Reset(b.idle)
	}
	return n, err
}

func (b *assetBody) Close() error {
	b.timer.Stop()
	b.cancel()
	return b.ReadCloser.Close()
}
