package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"truedown/internal/downloader"
	"truedown/internal/lantransfer"
	"truedown/internal/systemupdate"
)

const maxStartRequestBytes = 1024 * 1024
const maxTorrentStartRequestBytes = 6 * 1024 * 1024
const maxBatchRequestBytes = 64 * 1024
const maxBatchTaskIDs = 1000
const maxBrowserIntegrationItems = 256
const maxApplicationLogResponseBytes = 256 * 1024

type TokenAuth interface {
	Snapshot() (enabled bool, token string, managed bool)
	SetEnabled(bool) (string, error)
}

type UpdateService interface {
	Snapshot() systemupdate.Snapshot
	SetSettings(systemupdate.Settings) (systemupdate.Snapshot, error)
	UpdateTrueDown(context.Context) (systemupdate.Snapshot, error)
	InstallNext(context.Context) (systemupdate.Snapshot, error)
	SelectEngine(string) (systemupdate.Snapshot, error)
	RequestRestart() error
}

type ApplicationLogService interface {
	ReadTail(limit int64) (content string, truncated bool, updatedAt time.Time, err error)
	Enabled() bool
	SetEnabled(bool) error
	Clear() error
}

type downloadSourceReq struct {
	Type          string            `json:"type"`
	SuggestedName string            `json:"suggestedName"`
	Link          string            `json:"link"`
	Headers       map[string]string `json:"headers"`
	DownloadPage  string            `json:"downloadPage"`
}

type startReq struct {
	StartDownload  *bool                      `json:"startDownload"`
	StartQueue     bool                       `json:"startQueue"`
	CategoryID     *int64                     `json:"categoryId"`
	DownloadSource downloadSourceReq          `json:"downloadSource"`
	Folder         string                     `json:"folder"`
	Name           string                     `json:"name"`
	QueueID        int                        `json:"queueId"`
	Opts           *downloader.Aria2Opts      `json:"opts"`
	UseDefaults    bool                       `json:"useDefaults"`
	Dropbox        dropboxStartReq            `json:"dropbox"`
	ModuleOptions  map[string]json.RawMessage `json:"moduleOptions"`
}

type bitTorrentStartReq struct {
	Link          string               `json:"link"`
	TorrentBase64 string               `json:"torrentBase64"`
	Folder        string               `json:"folder"`
	Headers       map[string]string    `json:"headers"`
	DownloadPage  string               `json:"downloadPage"`
	Opts          downloader.Aria2Opts `json:"opts"`
}

type dropboxStartReq struct {
	Mode        string `json:"mode"`
	ApplyFilter bool   `json:"applyFilter"`
}

type browserIntegrationItem struct {
	Link          string            `json:"link"`
	DownloadPage  string            `json:"downloadPage"`
	Headers       map[string]string `json:"headers"`
	Description   string            `json:"description"`
	SuggestedName string            `json:"suggestedName"`
	Type          string            `json:"type"`
}

type browserIntegrationOptions struct {
	SilentAdd   bool `json:"silentAdd"`
	SilentStart bool `json:"silentStart"`
}

type browserIntegrationAddReq struct {
	Items   []browserIntegrationItem  `json:"items"`
	Options browserIntegrationOptions `json:"options"`
}

func (req *browserIntegrationAddReq) UnmarshalJSON(data []byte) error {
	type request browserIntegrationAddReq
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if len(data) > 0 && data[0] == '[' {
		var items []browserIntegrationItem
		if err := decoder.Decode(&items); err != nil {
			return err
		}
		for index := range items {
			if items[index].Type == "" {
				items[index].Type = "http"
			}
		}
		*req = browserIntegrationAddReq{Items: items}
		return nil
	}
	return decoder.Decode((*request)(req))
}

type batchReq struct {
	Action string  `json:"action"`
	IDs    []int64 `json:"ids"`
}

type authSettingsReq struct {
	Enabled *bool `json:"enabled"`
}

type engineSelectionReq struct {
	Engine string `json:"engine"`
}

func Register(mux *http.ServeMux, dm *downloader.Manager, auth TokenAuth, updateServices ...UpdateService) {
	RegisterWithLAN(mux, dm, auth, nil, updateServices...)
}

func RegisterWithLAN(mux *http.ServeMux, dm *downloader.Manager, auth TokenAuth, relay *lantransfer.Service, updateServices ...UpdateService) {
	registerKDownloader(mux, dm, relay)
	registerLANTransfer(mux, dm, relay)
	registerTaskDefaults(mux, dm)
	registerTaskDetails(mux, dm)
	registerFileGroups(mux, dm)
	if len(updateServices) > 0 && updateServices[0] != nil {
		registerUpdateEndpoints(mux, updateServices[0])
	}
	mux.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Write([]byte("pong"))
	})

	mux.HandleFunc("/add", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req browserIntegrationAddReq
		if !decodeBrowserIntegrationRequest(w, r, &req) {
			return
		}
		if len(req.Items) == 0 {
			http.Error(w, "at least one download item is required", http.StatusBadRequest)
			return
		}
		if len(req.Items) > maxBrowserIntegrationItems {
			http.Error(w, "too many download items", http.StatusRequestEntityTooLarge)
			return
		}
		for index, item := range req.Items {
			if item.Type != "http" && item.Type != "hls" {
				http.Error(w, fmt.Sprintf("item %d uses unsupported download type %q", index, item.Type), http.StatusBadRequest)
				return
			}
		}
		items := make([]downloader.BrowserImportItem, len(req.Items))
		for index, item := range req.Items {
			items[index] = downloader.BrowserImportItem{Link: item.Link, Name: item.SuggestedName, Headers: item.Headers, DownloadPage: item.DownloadPage}
			if item.Type == "hls" {
				items[index].Media = &downloader.MediaOptions{Protocol: "hls"}
			}
		}
		paused := req.Options.SilentAdd && !req.Options.SilentStart
		if forwarded, id, err := relay.Offer(items, paused, func() error { return dm.ValidateLANImport(items, paused) }); forwarded {
			writeLANOffer(w, id, err, "OK")
			return
		}
		if err := dm.AcceptBrowserImport(r.Context(), items, paused); err != nil {
			status := http.StatusInternalServerError
			if downloader.IsValidationError(err) {
				status = http.StatusBadRequest
			}
			if errors.Is(err, downloader.ErrBrowserImportBusy) {
				status = http.StatusServiceUnavailable
			}
			http.Error(w, "could not accept browser import", status)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/engine/capabilities", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, dm.EngineCapabilities())
	})
	mux.HandleFunc("/tasks/probe", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			Link         string                `json:"link"`
			Headers      map[string]string     `json:"headers"`
			DownloadPage string                `json:"downloadPage"`
			Opts         *downloader.Aria2Opts `json:"opts"`
			UseDefaults  bool                  `json:"useDefaults"`
		}
		if !decodeJSONRequest(w, r, maxStartRequestBytes, &req) {
			return
		}
		var opts downloader.Aria2Opts
		if req.Opts != nil {
			opts = *req.Opts
		}
		if req.UseDefaults {
			_, req.DownloadPage, req.Headers, opts = dm.ApplyTaskDefaults("", req.DownloadPage, req.Headers, req.Opts)
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(25 * time.Second))
		result, err := dm.ProbeLink(r.Context(), req.Link, req.Headers, req.DownloadPage, opts)
		if err != nil {
			status := http.StatusBadGateway
			switch {
			case downloader.IsValidationError(err):
				status = http.StatusBadRequest
			case errors.Is(err, downloader.ErrProbeUnavailable):
				status = http.StatusConflict
			case errors.Is(err, downloader.ErrProbeBusy):
				status = http.StatusTooManyRequests
			case errors.Is(err, context.Canceled):
				return
			}
			http.Error(w, err.Error(), status)
			return
		}
		writeJSON(w, http.StatusOK, result)
	})

	// TrueDown has a global admission queue, but no ABDM named queues.
	mux.HandleFunc("/queues", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, []struct{}{})
	})

	mux.HandleFunc("/auth/token", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		enabled, token, _ := auth.Snapshot()
		response := struct {
			Enabled bool   `json:"enabled"`
			Token   string `json:"token,omitempty"`
		}{Enabled: enabled}
		if enabled {
			response.Token = token
		}
		writeJSON(w, http.StatusOK, response)
	})

	mux.HandleFunc("/auth/settings", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			enabled, _, managed := auth.Snapshot()
			w.Header().Set("Cache-Control", "no-store")
			writeJSON(w, http.StatusOK, map[string]bool{"enabled": enabled, "managed": managed})
		case http.MethodPost:
			var req authSettingsReq
			if !decodeJSONRequest(w, r, 4096, &req) {
				return
			}
			if req.Enabled == nil {
				http.Error(w, "enabled must be an explicit boolean", http.StatusBadRequest)
				return
			}
			token, err := auth.SetEnabled(*req.Enabled)
			if err != nil {
				http.Error(w, err.Error(), http.StatusConflict)
				return
			}
			enabled, _, managed := auth.Snapshot()
			w.Header().Set("Cache-Control", "no-store")
			response := struct {
				Enabled bool   `json:"enabled"`
				Managed bool   `json:"managed"`
				Token   string `json:"token,omitempty"`
			}{Enabled: enabled, Managed: managed}
			if enabled {
				response.Token = token
			}
			writeJSON(w, http.StatusOK, response)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/settings/download-rules", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, dm.DownloadRules())
		case http.MethodPost:
			var req downloader.DownloadRulesUpdate
			if !decodeJSONRequest(w, r, 16*1024, &req) {
				return
			}
			rules, err := dm.UpdateDownloadRules(req)
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to persist download rules", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, rules)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/settings/collection-layout", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, dm.CollectionLayout())
		case http.MethodPost:
			var settings downloader.CollectionLayoutSettings
			if !decodeJSONRequest(w, r, 1024, &settings) {
				return
			}
			if err := dm.SetCollectionLayout(settings); err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to persist collection layout", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, settings)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/settings/runtime", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, dm.RuntimeSettings())
		case http.MethodPost:
			var req downloader.RuntimeSettingsUpdate
			if !decodeJSONRequest(w, r, 4096, &req) {
				return
			}
			settings, err := dm.UpdateRuntimeSettings(req)
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to apply runtime settings", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, settings)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/settings/tracker-research", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, dm.TrackerResearchSettings())
		case http.MethodPost:
			var req downloader.TrackerResearchSettingsUpdate
			if !decodeJSONRequest(w, r, 16*1024, &req) {
				return
			}
			settings, err := dm.UpdateTrackerResearchSettings(req)
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to apply tracker research settings", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, settings)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/modules", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"modules": dm.Modules()})
		case http.MethodPost:
			var req downloader.ModuleInstallRequest
			if !decodeJSONRequest(w, r, 4096, &req) {
				return
			}
			if req.Installed == nil {
				http.Error(w, "installed is required", http.StatusBadRequest)
				return
			}
			module, err := dm.SetModuleInstalled(req.ID, *req.Installed)
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to persist resolver module settings", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, module)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/modules/package", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodPost:
			var req downloader.ModulePackageInstallRequest
			if !decodeJSONRequest(w, r, 70*1024, &req) {
				return
			}
			module, err := dm.InstallModulePackage(req.Package)
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to persist resolver component update", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, module)
		case http.MethodDelete:
			module, err := dm.ResetModulePackage(r.URL.Query().Get("id"))
			if err != nil {
				if downloader.IsValidationError(err) {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				http.Error(w, "failed to reset resolver component", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, module)
		default:
			w.Header().Set("Allow", "POST, DELETE")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc("/modules/update", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, dm.ModuleUpdateStatus())
		case http.MethodPost:
			var request struct {
				ID string `json:"id"`
			}
			if !decodeJSONRequest(w, r, 4096, &request) {
				return
			}
			if err := dm.StartModuleUpdate(request.ID); err != nil {
				http.Error(w, "module update could not start", http.StatusBadRequest)
				return
			}
			writeJSON(w, http.StatusAccepted, dm.ModuleUpdateStatus())
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/start-headless-download", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req startReq
		if !decodeJSONRequest(w, r, maxStartRequestBytes, &req) {
			return
		}
		if req.DownloadSource.Link == "" {
			http.Error(w, "downloadSource.link is required", http.StatusBadRequest)
			return
		}
		if req.DownloadSource.Type != "" && req.DownloadSource.Type != "http" && req.DownloadSource.Type != "hls" {
			http.Error(w, "unsupported downloadSource.type", http.StatusBadRequest)
			return
		}
		if req.CategoryID != nil || req.StartQueue || (req.DownloadSource.Type != "" && req.QueueID != 0) {
			http.Error(w, "ABDM named queues and categories are not supported", http.StatusBadRequest)
			return
		}
		if req.Name == "" {
			req.Name = req.DownloadSource.SuggestedName
		}
		var opts downloader.Aria2Opts
		if req.Opts != nil {
			opts = *req.Opts
		}
		if req.UseDefaults {
			req.Folder, req.DownloadSource.DownloadPage, req.DownloadSource.Headers, opts = dm.ApplyTaskDefaults(
				req.Folder, req.DownloadSource.DownloadPage, req.DownloadSource.Headers, req.Opts)
		}
		if req.DownloadSource.Type == "hls" {
			if opts.Media != nil && opts.Media.Protocol != "hls" {
				http.Error(w, "conflicting media protocol", http.StatusBadRequest)
				return
			}
			if opts.Media == nil {
				opts.Media = &downloader.MediaOptions{Protocol: "hls"}
			}
		} else if req.DownloadSource.Type == "http" && opts.Media != nil {
			http.Error(w, "HTTP source cannot set media options", http.StatusBadRequest)
			return
		}
		// Typed ABDM requests default to paused. Legacy TrueDown clients retain auto-start.
		paused := req.DownloadSource.Type != ""
		if req.StartDownload != nil {
			paused = !*req.StartDownload
		}
		opts = opts.WithStartPaused(paused)
		moduleOptions := req.ModuleOptions
		if moduleOptions == nil {
			moduleOptions = make(map[string]json.RawMessage)
		}
		if _, exists := moduleOptions[downloader.DropboxModuleID]; !exists {
			legacyMode := strings.TrimSpace(req.Dropbox.Mode)
			if legacyMode != "" || req.Dropbox.ApplyFilter {
				if legacyMode == "" {
					legacyMode = downloader.DropboxModeDirect
				}
				legacy, _ := json.Marshal(map[string]any{"mode": legacyMode, "applyFilter": req.Dropbox.ApplyFilter})
				moduleOptions[downloader.DropboxModuleID] = legacy
			}
		}
		remoteOpts := opts
		remoteOpts.ProxyMode = ""
		remoteOpts.Media = nil
		items := []downloader.BrowserImportItem{{
			Link: req.DownloadSource.Link, Name: req.Name, Headers: req.DownloadSource.Headers,
			DownloadPage: req.DownloadSource.DownloadPage, Media: opts.Media, Options: &remoteOpts, Modules: moduleOptions,
		}}
		if forwarded, id, err := relay.Offer(items, paused, func() error { return dm.ValidateLANImport(items, paused) }); forwarded {
			writeLANOffer(w, id, err, "OK FORWARD "+id)
			return
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(6 * time.Minute))
		resolved, handled, resolveErr := dm.AddWithModules(
			r.Context(), req.DownloadSource.Link, req.Name, req.Folder,
			req.DownloadSource.Headers, req.DownloadSource.DownloadPage,
			req.QueueID, opts, moduleOptions,
		)
		if resolveErr != nil {
			if downloader.IsValidationError(resolveErr) {
				http.Error(w, resolveErr.Error(), http.StatusBadRequest)
				return
			}
			http.Error(w, resolveErr.Error(), http.StatusBadGateway)
			return
		}
		if handled {
			writeModuleAddResponse(w, resolved)
			return
		}
		link := req.DownloadSource.Link
		t, duplicate, err := dm.AddTask(
			link,
			req.Name,
			req.Folder,
			req.DownloadSource.Headers,
			req.DownloadSource.DownloadPage,
			req.QueueID,
			opts,
		)
		if err != nil {
			if downloader.IsValidationError(err) {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			http.Error(w, "failed to create download task", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		if duplicate {
			w.Header().Set("X-TrueDown-Duplicate", "true")
			w.Write([]byte("OK " + strconv.FormatInt(t.ID, 10) + " DUPLICATE"))
			return
		}
		w.Write([]byte("OK " + strconv.FormatInt(t.ID, 10)))
	})

	mux.HandleFunc("/start-bt-download", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req bitTorrentStartReq
		if relay.Mode() == lantransfer.ModeSend {
			http.Error(w, "LAN forwarding currently supports HTTP(S) downloads only", http.StatusConflict)
			return
		}
		if !decodeJSONRequest(w, r, maxTorrentStartRequestBytes, &req) {
			return
		}
		hasLink := strings.TrimSpace(req.Link) != ""
		hasFile := strings.TrimSpace(req.TorrentBase64) != ""
		if hasLink == hasFile {
			http.Error(w, "provide exactly one BitTorrent link or torrent file", http.StatusBadRequest)
			return
		}
		var task *downloader.Task
		var duplicate bool
		var err error
		if hasFile {
			data, decodeErr := base64.StdEncoding.DecodeString(req.TorrentBase64)
			if decodeErr != nil {
				http.Error(w, "invalid torrent file encoding", http.StatusBadRequest)
				return
			}
			task, duplicate, err = dm.AddTorrentMetainfo(data, req.Folder, req.Opts)
		} else {
			task, duplicate, err = dm.AddBitTorrentLink(req.Link, req.Folder, req.Headers, req.DownloadPage, req.Opts)
		}
		if err != nil {
			if downloader.IsValidationError(err) {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			http.Error(w, "failed to create BitTorrent task", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		if duplicate {
			w.Header().Set("X-TrueDown-Duplicate", "true")
			w.Write([]byte("OK " + strconv.FormatInt(task.ID, 10) + " DUPLICATE"))
			return
		}
		w.Write([]byte("OK " + strconv.FormatInt(task.ID, 10)))
	})

	mux.HandleFunc("/queue/pause", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, dm.PauseQueue())
	})

	mux.HandleFunc("/queue/resume", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, dm.ResumeQueue())
	})

	mux.HandleFunc("/system/open-downloads", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if err := dm.OpenDownloadDirectory(); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/tasks/preview", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// The manager applies the file-type limit. Media offsets can exceed 64 MiB.
		var offset uint64
		if raw := strings.TrimSpace(r.URL.Query().Get("offset")); raw != "" {
			offset, err = strconv.ParseUint(raw, 10, 53)
			if err != nil {
				http.Error(w, "Invalid preview offset", http.StatusBadRequest)
				return
			}
		}
		chunk, err := dm.PreviewTask(id, int64(offset), r.URL.Query().Get("version"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusOK, chunk)
	})
	mux.HandleFunc("/tasks/preview/stream", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		file, release, info, mediaMIME, err := dm.OpenPreviewStream(id, r.URL.Query().Get("version"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		defer release()
		defer file.Close()
		w.Header().Set("Content-Type", mediaMIME)
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
	})
	mux.HandleFunc("/tasks/archive-preview", archivePreviewHandler(dm.ArchivePreview))

	mux.HandleFunc("/tasks/open-with", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := dm.OpenTaskWith(id); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/tasks/open-file", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := dm.OpenTaskFile(id); err != nil {
			if downloader.IsValidationError(err) {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/tasks/open-folder", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := dm.OpenTaskDirectory(id); err != nil {
			if downloader.IsValidationError(err) {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Write([]byte("OK"))
	})

	changeSlots := make(chan struct{}, 8)
	mux.HandleFunc("/tasks/changes", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		after, err := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
		if err != nil || after < 0 || after > 9007199254740991 {
			http.Error(w, "invalid task revision", http.StatusBadRequest)
			return
		}
		select {
		case changeSlots <- struct{}{}:
			defer func() { <-changeSlots }()
		default:
			http.Error(w, "too many task change readers", http.StatusTooManyRequests)
			return
		}
		revision, err := dm.WaitTaskChanges(r.Context(), after, 10*time.Second)
		if err != nil {
			return
		}
		writeJSON(w, http.StatusOK, map[string]int64{"revision": revision})
	})

	mux.HandleFunc("/tasks", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		query := r.URL.Query()
		limit, err := boundedQueryIntValue(query, "limit", 100, 1, 200)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		offset, err := boundedQueryIntValue(query, "offset", 0, 0, 10_000_000)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		status, err := taskStatusFilter(query.Get("status"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		search := strings.TrimSpace(query.Get("search"))
		if len(search) > 512 {
			http.Error(w, "search is too long", http.StatusBadRequest)
			return
		}
		sortField, sortOrder, err := taskSort(query.Get("sort"), query.Get("order"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		category := query.Get("category")
		module := query.Get("module")
		if len(category) > 64 || len(module) > 64 {
			http.Error(w, "invalid task filters", http.StatusBadRequest)
			return
		}
		page, notModified := dm.PageTaskSnapshotsScoped(
			offset, limit, status, search, sortField, sortOrder, downloader.TaskListScope{Category: category, Module: module}, r.Header.Get("If-None-Match"),
		)
		w.Header().Set("ETag", page.Version)
		if notModified {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if rowsVersion := query.Get("rowsVersion"); rowsVersion != "" && rowsVersion == page.RowsVersion {
			page.Tasks = nil
			page.RowsUnchanged = true
		}
		writeJSON(w, http.StatusOK, page)
	})

	mux.HandleFunc("/tasks/selection", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		query := r.URL.Query()
		status, err := taskStatusFilter(query.Get("status"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		search, category := query.Get("search"), query.Get("category")
		module := query.Get("module")
		if len(search) > 512 || len(category) > 64 || len(module) > 64 {
			http.Error(w, "invalid selection filters", http.StatusBadRequest)
			return
		}
		entries, err := dm.SelectTasksScoped(status, search, downloader.TaskListScope{Category: category, Module: module})
		if err != nil {
			http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"tasks": entries})
	})

	mux.HandleFunc("/tasks/batch", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req batchReq
		if !decodeJSONRequest(w, r, maxBatchRequestBytes, &req) {
			return
		}
		if req.Action == "requeue-errors" {
			req.IDs = dm.TaskIDsByStatus(downloader.StatusError, maxBatchTaskIDs)
		}
		if len(req.IDs) == 0 {
			http.Error(w, "at least one task id is required", http.StatusBadRequest)
			return
		}
		if req.Action != "requeue-errors" && len(req.IDs) > maxBatchTaskIDs {
			http.Error(w, "too many task ids", http.StatusRequestEntityTooLarge)
			return
		}
		var result downloader.TaskOperationResult
		switch req.Action {
		case "pause":
			result = dm.PauseTasks(req.IDs)
		case "resume":
			result = dm.ResumeTasks(req.IDs)
		case "finish-media":
			result = dm.FinishMediaTasks(req.IDs)
		case "remove":
			result = dm.RemoveTasks(req.IDs)
		case "requeue", "requeue-errors":
			result = dm.RequeueTasks(req.IDs)
		default:
			http.Error(w, "unsupported batch action", http.StatusBadRequest)
			return
		}
		if req.Action == "requeue-errors" {
			result.Remaining = dm.TaskCountByStatus(downloader.StatusError)
		}
		writeJSON(w, http.StatusOK, result)
	})

	// POST /tasks/{id}/requeue — re-enqueue a failed task
	mux.HandleFunc("/tasks/requeue", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, "invalid id", http.StatusBadRequest)
			return
		}
		if err := dm.RequeueTask(id); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/tasks/pause", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := dm.PauseTask(id); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Write([]byte("OK"))
	})

	mux.HandleFunc("/tasks/resume", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := dm.ResumeTask(id); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Write([]byte("OK"))
	})

	// POST /tasks/delete — delete a single done/error task by id
	mux.HandleFunc("/tasks/delete", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, "invalid id", http.StatusBadRequest)
			return
		}
		if !dm.DeleteTask(id) {
			http.Error(w, "task not found or still active", http.StatusBadRequest)
			return
		}
		w.Write([]byte("OK"))
	})

	// POST /tasks/clear-done — remove all completed tasks
	mux.HandleFunc("/tasks/clear-done", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		n := dm.ClearDone()
		w.Header().Set("Content-Type", "text/plain")
		w.Write([]byte("OK " + strconv.Itoa(n)))
	})
}

func RegisterDiagnostics(mux *http.ServeMux, applicationLog ApplicationLogService) {
	if applicationLog == nil {
		return
	}
	mux.HandleFunc("/system/logs", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			content, truncated, updatedAt, err := applicationLog.ReadTail(maxApplicationLogResponseBytes)
			if err != nil {
				http.Error(w, "failed to read application log", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			writeJSON(w, http.StatusOK, struct {
				Content   string    `json:"content"`
				Truncated bool      `json:"truncated"`
				UpdatedAt time.Time `json:"updatedAt"`
				Enabled   bool      `json:"enabled"`
			}{content, truncated, updatedAt, applicationLog.Enabled()})
		case http.MethodPost:
			var req struct {
				Enabled *bool `json:"enabled"`
				Clear   bool  `json:"clear"`
			}
			if !decodeJSONRequest(w, r, 1024, &req) {
				return
			}
			var err error
			if req.Clear {
				err = applicationLog.Clear()
			} else if req.Enabled != nil {
				err = applicationLog.SetEnabled(*req.Enabled)
			} else {
				http.Error(w, "enabled or clear is required", http.StatusBadRequest)
				return
			}
			if err != nil {
				http.Error(w, "failed to update application log", http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"enabled": applicationLog.Enabled()})
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
}

func RegisterLifecycle(mux *http.ServeMux, requestExit func()) {
	if requestExit == nil {
		return
	}
	mux.HandleFunc("/system/exit", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		requestExit()
		writeJSON(w, http.StatusAccepted, map[string]bool{"accepted": true})
	})
}

func registerUpdateEndpoints(mux *http.ServeMux, updates UpdateService) {
	mux.HandleFunc("/system/update", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, updates.Snapshot())
	})

	mux.HandleFunc("/settings/updates", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, updates.Snapshot())
		case http.MethodPost:
			var req systemupdate.Settings
			if !decodeJSONRequest(w, r, 4096, &req) {
				return
			}
			if req.AutoUpdateTrueDown == nil && req.AutoUpdateNext == nil {
				http.Error(w, "provide an automatic update preference", http.StatusBadRequest)
				return
			}
			snapshot, err := updates.SetSettings(req)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			writeJSON(w, http.StatusOK, snapshot)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/system/update/check", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if startBackgroundUpdate(w, r, updates, "truedown") {
			return
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(10 * time.Minute))
		snapshot, err := updates.UpdateTrueDown(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		writeJSON(w, http.StatusOK, snapshot)
	})

	mux.HandleFunc("/system/update/restart", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if err := updates.RequestRestart(); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]bool{"accepted": true})
	})

	mux.HandleFunc("/system/engine/next", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if startBackgroundUpdate(w, r, updates, "next-engine") {
			return
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(10 * time.Minute))
		snapshot, err := updates.InstallNext(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		writeJSON(w, http.StatusOK, snapshot)
	})

	mux.HandleFunc("/system/engine/select", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req engineSelectionReq
		if !decodeJSONRequest(w, r, 4096, &req) {
			return
		}
		snapshot, err := updates.SelectEngine(req.Engine)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusOK, snapshot)
	})
}

func writeModuleAddResponse(w http.ResponseWriter, result downloader.ModuleAddResult) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-TrueDown-Module", result.ModuleID)
	if result.Collection {
		w.Header().Set("X-TrueDown-Collection", "true")
		w.Header().Set("X-TrueDown-Created", strconv.Itoa(len(result.Tasks)))
		w.Header().Set("X-TrueDown-Filtered", strconv.Itoa(result.Filtered))
		if result.ModuleID == downloader.DropboxModuleID {
			w.Header().Set("X-TrueDown-Dropbox-Expanded", "true")
		}
		response := fmt.Sprintf("OK %d FILES", len(result.Tasks))
		if result.Filtered > 0 {
			response += fmt.Sprintf(" %d FILTERED", result.Filtered)
		}
		if result.Duplicates > 0 {
			response += fmt.Sprintf(" %d DUPLICATE", result.Duplicates)
		}
		w.Write([]byte(response))
		return
	}
	if len(result.Tasks) == 0 || result.Tasks[0] == nil {
		http.Error(w, "resolver module created no task", http.StatusBadGateway)
		return
	}
	task := result.Tasks[0]
	if result.Duplicates > 0 {
		w.Header().Set("X-TrueDown-Duplicate", "true")
		w.Write([]byte("OK " + strconv.FormatInt(task.ID, 10) + " DUPLICATE"))
		return
	}
	w.Write([]byte("OK " + strconv.FormatInt(task.ID, 10)))
}

func decodeJSONRequest(w http.ResponseWriter, r *http.Request, maxBytes int64, target any) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		http.Error(w, "content type must be application/json", http.StatusUnsupportedMediaType)
		return false
	}
	return decodeBoundedJSONObject(w, r, maxBytes, target, "invalid JSON request", "request must contain one JSON object")
}

func decodeBrowserIntegrationRequest(w http.ResponseWriter, r *http.Request, target any) bool {
	contentType := strings.TrimSpace(r.Header.Get("Content-Type"))
	if contentType != "" {
		mediaType, _, err := mime.ParseMediaType(contentType)
		if err != nil || (mediaType != "application/json" && mediaType != "text/plain") {
			http.Error(w, "content type must be application/json or text/plain", http.StatusUnsupportedMediaType)
			return false
		}
	}
	return decodeBoundedJSONObject(
		w, r, maxStartRequestBytes, target,
		"invalid browser integration request", "request must contain one JSON object or legacy array",
	)
}

func decodeBoundedJSONObject(
	w http.ResponseWriter,
	r *http.Request,
	maxBytes int64,
	target any,
	invalidMessage string,
	objectMessage string,
) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, invalidMessage, http.StatusBadRequest)
		return false
	}
	data = bytes.TrimSpace(data)
	_, browserRequest := target.(*browserIntegrationAddReq)
	if len(data) == 0 || (data[0] != '{' && !(browserRequest && data[0] == '[')) {
		http.Error(w, objectMessage, http.StatusBadRequest)
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		http.Error(w, invalidMessage, http.StatusBadRequest)
		return false
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		http.Error(w, objectMessage, http.StatusBadRequest)
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		return
	}
}

func boundedQueryInt(r *http.Request, name string, fallback, minimum, maximum int) (int, error) {
	return boundedQueryIntValue(r.URL.Query(), name, fallback, minimum, maximum)
}

func boundedQueryIntValue(query url.Values, name string, fallback, minimum, maximum int) (int, error) {
	raw := strings.TrimSpace(query.Get(name))
	if raw == "" {
		return fallback, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < minimum || value > maximum {
		return 0, fmt.Errorf("%s must be between %d and %d", name, minimum, maximum)
	}
	return value, nil
}

func taskStatusFilter(raw string) (downloader.Status, error) {
	switch downloader.Status(strings.TrimSpace(raw)) {
	case "", "all":
		return "", nil
	case downloader.StatusQueued, downloader.StatusDownloading, downloader.StatusPaused, downloader.StatusDone, downloader.StatusError:
		return downloader.Status(strings.TrimSpace(raw)), nil
	default:
		return "", fmt.Errorf("invalid task status")
	}
}

func taskSort(rawField, rawOrder string) (string, string, error) {
	field := strings.ToLower(strings.TrimSpace(rawField))
	order := strings.ToLower(strings.TrimSpace(rawOrder))
	if field == "" {
		if order != "" {
			return "", "", fmt.Errorf("order requires a sort field")
		}
		return "", "", nil
	}
	switch field {
	case "id", "file", "status", "link", "progress", "size", "speed", "remaining", "created":
	default:
		return "", "", fmt.Errorf("invalid task sort field")
	}
	if order == "" {
		order = "asc"
	}
	if order != "asc" && order != "desc" {
		return "", "", fmt.Errorf("task sort order must be asc or desc")
	}
	return field, order, nil
}

func taskID(r *http.Request) (int64, error) {
	raw := strings.TrimSpace(r.URL.Query().Get("id"))
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("invalid id")
	}
	return id, nil
}

func archivePreviewHandler(preview func(int64, int, string) (downloader.ArchivePreview, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		for key, values := range r.URL.Query() {
			if (key != "id" && key != "cursor" && key != "version") || len(values) != 1 {
				http.Error(w, "Invalid archive preview query", http.StatusBadRequest)
				return
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		id, err := taskID(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		cursor, err := boundedQueryInt(r, "cursor", 0, 0, 100000)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		result, err := preview(id, int(cursor), r.URL.Query().Get("version"))
		if err != nil {
			if err.Error() == "This archive format cannot be previewed" {
				http.Error(w, err.Error(), http.StatusUnsupportedMediaType)
				return
			}
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusOK, result)

	}
}
