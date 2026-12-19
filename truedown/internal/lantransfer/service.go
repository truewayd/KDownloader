package lantransfer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"truedown/internal/downloader"
	"truedown/internal/safefile"
)

const (
	ImportPath         = "/lan/v1/imports"
	MaxPayload         = 1024*1024 + 256
	pendingLimit       = 64
	slotLimit          = 96
	assignmentLifetime = 7 * 24 * time.Hour
	ModeLocal          = "local"
	ModeSend           = "send"
	ModeReceive        = "receive"
)

type Settings struct {
	Mode    string `json:"mode"`
	PeerID  string `json:"peerId"`
	Address string `json:"address"`
}

type Assignment struct {
	ID     string                         `json:"id"`
	Items  []downloader.BrowserImportItem `json:"items"`
	Paused bool                           `json:"paused"`
}

type Receipt struct {
	ID       string `json:"id"`
	Accepted bool   `json:"accepted"`
}

type JobStatus struct {
	ID      string    `json:"id"`
	PeerID  string    `json:"peerId"`
	State   string    `json:"state"`
	Reason  string    `json:"reason,omitempty"`
	Count   int       `json:"count"`
	Created time.Time `json:"created"`
	Updated time.Time `json:"updated"`
}

type job struct {
	JobStatus
	Payload  json.RawMessage `json:"payload,omitempty"`
	Digest   string          `json:"digest,omitempty"`
	next     time.Time
	attempts int
}

type Snapshot struct {
	Settings
	DeviceID      string      `json:"deviceId"`
	Receiving     bool        `json:"receiving"`
	TransferPort  uint16      `json:"transferPort,omitempty"`
	DiscoveryPort uint16      `json:"discoveryPort,omitempty"`
	ListenerError bool        `json:"listenerError"`
	Pending       int         `json:"pending"`
	Jobs          []JobStatus `json:"jobs"`
}

var ErrReceivePortsUnavailable = errors.New("LAN receiver port pairs unavailable")

type Service struct {
	mu                   sync.Mutex
	settings             Settings
	configFile, stateDir string
	identity             deviceIdentity
	jobs                 [slotLimit]job
	receiver             *receiver
	listenerError        bool
	handler              http.Handler
	ctx                  context.Context
	stop                 context.CancelFunc
	wake                 chan struct{}
	done                 chan struct{}
	inflight             string
	cancelDelivery       context.CancelFunc
}

func Open(configDir, stateDir string, handler http.Handler) (*Service, error) {
	identity, err := loadIdentity(filepath.Join(configDir, "lan-identity.json"))
	if err != nil {
		return nil, err
	}
	s := &Service{
		identity: identity, handler: handler,
		configFile: filepath.Join(configDir, "lan-transfer.json"),
		stateDir:   filepath.Join(stateDir, "lan-outbox"),
		settings:   Settings{Mode: ModeLocal},
		wake:       make(chan struct{}, 1), done: make(chan struct{}),
	}
	if err := readJSON(s.configFile, 4096, &s.settings); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if err := s.validateSettings(s.settings); err != nil {
		return nil, err
	}
	for index := range s.jobs {
		if err := readJSON(s.slotPath(index), MaxPayload+4096, &s.jobs[index]); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
	}
	s.ctx, s.stop = context.WithCancel(context.Background())
	if s.settings.Mode == ModeReceive {
		s.receiver, err = s.startReceiver()
		s.listenerError = err != nil
	}
	go s.run()
	return s, nil
}

func readJSON(path string, limit int64, target any) error {
	data, err := safefile.ReadFile(path, limit)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, target)
}

func writeJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return safefile.WriteFile(path, data, 0600)
}

func (s *Service) Close() {
	s.mu.Lock()
	s.stop()
	if s.receiver != nil {
		s.receiver.close()
		s.receiver = nil
	}
	s.mu.Unlock()
	<-s.done
}

func (s *Service) Mode() string {
	if s == nil {
		return ModeLocal
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.Mode
}

func (s *Service) validateSettings(settings Settings) error {
	switch settings.Mode {
	case ModeSend:
		if !validID(settings.PeerID, sha256.Size) {
			return errors.New("enter the receiving device's pairing code")
		}
	case ModeReceive, ModeLocal:
		if settings.PeerID != "" && !validID(settings.PeerID, sha256.Size) {
			return errors.New("invalid pairing code")
		}
	default:
		return errors.New("invalid LAN transfer mode")
	}
	if settings.PeerID == s.identity.id {
		return errors.New("choose a different TrueDown device")
	}
	if settings.Address != "" && !privateIPv4(settings.Address).IsValid() {
		return errors.New("enter a private IPv4 address")
	}
	return nil
}

func (s *Service) SetSettings(settings Settings) error {
	settings.PeerID = strings.ToLower(strings.TrimSpace(settings.PeerID))
	settings.Address = strings.TrimSpace(settings.Address)
	if settings.Mode != ModeSend {
		settings.Address = ""
	}
	if err := s.validateSettings(settings); err != nil {
		return &downloader.ValidationError{Message: err.Error()}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var started *receiver
	if settings.Mode == ModeReceive && s.receiver == nil {
		var err error
		started, err = s.startReceiver()
		if err != nil {
			s.listenerError = s.settings.Mode == ModeReceive
			return err
		}
	}
	if err := writeJSON(s.configFile, settings); err != nil {
		if started != nil {
			started.close()
		}
		return errors.New("could not save LAN transfer settings")
	}
	if s.settings != settings && s.cancelDelivery != nil {
		s.cancelDelivery()
	}
	s.settings = settings
	s.listenerError = false
	if started != nil {
		s.receiver = started
	}
	if settings.Mode != ModeReceive && s.receiver != nil {
		s.receiver.close()
		s.receiver = nil
	}
	for i := range s.jobs {
		s.jobs[i].next = time.Time{}
	}
	s.signal()
	return nil
}

func (s *Service) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	view := Snapshot{
		Settings: s.settings, DeviceID: s.identity.id, Jobs: []JobStatus{},
		Receiving: s.receiver != nil, ListenerError: s.listenerError,
	}
	if s.receiver != nil {
		view.TransferPort, view.DiscoveryPort = s.receiver.ports.transfer, s.receiver.ports.discovery
	}
	for _, entry := range s.jobs {
		if entry.ID != "" {
			view.Jobs = append(view.Jobs, entry.JobStatus)
			if entry.State == "pending" {
				view.Pending++
			}
		}
	}
	slices.SortFunc(view.Jobs, func(a, b JobStatus) int {
		if (a.State == "pending") != (b.State == "pending") {
			if a.State == "pending" {
				return -1
			}
			return 1
		}
		return b.Updated.Compare(a.Updated)
	})
	return view
}

func (s *Service) slotPath(index int) string {
	return filepath.Join(s.stateDir, fmt.Sprintf("assignment-%02d.json", index))
}

func (s *Service) saveJob(index int, entry job) error {
	if err := writeJSON(s.slotPath(index), entry); err != nil {
		return errors.New("could not persist LAN assignment")
	}
	s.jobs[index] = entry
	return nil
}

// Offer chooses the local or relay route while holding the settings lock.
// A successful relay result only acknowledges the sender's durable outbox.
func (s *Service) Offer(items []downloader.BrowserImportItem, paused bool, validate func() error) (bool, string, error) {
	if s == nil {
		return false, "", nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.settings.Mode != ModeSend {
		return false, "", nil
	}
	if err := validate(); err != nil {
		return true, "", err
	}
	id, err := randomID(16)
	if err != nil {
		return true, "", err
	}
	request := Assignment{Items: items, Paused: paused}
	data, err := json.Marshal(request)
	if err != nil {
		return true, "", err
	}
	digest := sha256.Sum256(data)
	fingerprint := hex.EncodeToString(digest[:])
	slot := -1
	count, size := 0, 0
	for i, entry := range s.jobs {
		if entry.State == "pending" {
			if entry.PeerID == s.settings.PeerID && entry.Digest == fingerprint {
				return true, entry.ID, nil
			}
			count++
			size += len(entry.Payload)
		} else if slot < 0 || entry.Updated.Before(s.jobs[slot].Updated) {
			slot = i
		}
	}
	request.ID = id
	data, err = json.Marshal(request)
	if err != nil {
		return true, "", err
	}
	if len(data) > MaxPayload {
		return true, "", &downloader.ValidationError{Message: "LAN assignment exceeds 1 MiB"}
	}
	if slot < 0 || count >= pendingLimit || size+len(data) > 16*1024*1024 {
		return true, "", downloader.ErrBrowserImportBusy
	}
	now := time.Now()
	entry := job{
		JobStatus: JobStatus{ID: id, PeerID: s.settings.PeerID, State: "pending", Count: len(items), Created: now, Updated: now},
		Payload:   data, Digest: fingerprint,
	}
	if err := s.saveJob(slot, entry); err != nil {
		return true, "", err
	}
	s.signal()
	return true, id, nil
}

func (s *Service) Cancel(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inflight == id {
		return errors.New("assignment is currently being sent; retry shortly")
	}
	for i, entry := range s.jobs {
		if entry.ID == id && entry.State == "pending" {
			return s.finish(i, entry, "cancelled", "")
		}
	}
	return errors.New("assignment is no longer pending")
}

func (s *Service) finish(index int, entry job, state, reason string) error {
	entry.State, entry.Reason, entry.Updated = state, reason, time.Now()
	entry.Payload, entry.Digest = nil, ""
	return s.saveJob(index, entry)
}

func (s *Service) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Service) run() {
	defer close(s.done)
	timer := time.NewTicker(2 * time.Second)
	defer timer.Stop()
	for s.ctx.Err() == nil {
		for s.ctx.Err() == nil && s.deliverNext() {
		}
		select {
		case <-s.ctx.Done():
			return
		case <-s.wake:
		case <-timer.C:
		}
	}
}

func (s *Service) deliverNext() bool {
	s.mu.Lock()
	now := time.Now()
	index := -1
	for i, entry := range s.jobs {
		if entry.State != "pending" || now.Before(entry.next) {
			continue
		}
		if now.Sub(entry.Created) >= assignmentLifetime {
			if s.finish(i, entry, "expired", "") != nil {
				s.jobs[i].next = now.Add(time.Minute)
			}
			continue
		}
		if s.settings.Mode == ModeSend && entry.PeerID == s.settings.PeerID &&
			(index < 0 || entry.Created.Before(s.jobs[index].Created)) {
			index = i
		}
	}
	if index < 0 {
		s.mu.Unlock()
		return false
	}
	entry, settings := s.jobs[index], s.settings
	ctx, cancel := context.WithTimeout(s.ctx, 8*time.Second)
	s.inflight, s.cancelDelivery = entry.ID, cancel
	s.mu.Unlock()

	state, reason := s.deliver(ctx, settings, entry)
	cancel()

	s.mu.Lock()
	defer s.mu.Unlock()
	s.inflight, s.cancelDelivery = "", nil
	if state != "pending" {
		if s.finish(index, entry, state, reason) == nil {
			return true
		}
		reason = "storage"
	}
	if s.settings == settings {
		delay := time.Duration(2<<min(entry.attempts, 5)) * time.Second
		entry.next = time.Now().Add(delay)
		entry.attempts++
		entry.Reason = reason
		entry.Updated = time.Now()
		s.jobs[index] = entry
	}
	return state == "received" || state == "rejected"
}
