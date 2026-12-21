package api

import (
	"encoding/hex"
	"errors"
	"net/http"

	"truedown/internal/downloader"
	"truedown/internal/lantransfer"
)

func registerLANTransfer(mux *http.ServeMux, dm *downloader.Manager, relay *lantransfer.Service) {
	if relay == nil {
		return
	}
	mux.HandleFunc("/settings/lan-transfer", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, relay.Snapshot())
		case http.MethodPost:
			var settings lantransfer.Settings
			if !decodeJSONRequest(w, r, 4096, &settings) {
				return
			}
			if err := relay.SetSettings(settings); err != nil {
				if errors.Is(err, lantransfer.ErrReceivePortsUnavailable) {
					http.Error(w, "LAN_RECEIVE_PORTS_UNAVAILABLE", http.StatusConflict)
					return
				}
				writeLANImportError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, relay.Snapshot())
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc("POST /settings/lan-transfer/discover", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		peers, err := relay.Discover(r.Context())
		if err != nil {
			http.Error(w, "LAN discovery unavailable", http.StatusServiceUnavailable)
			return
		}
		writeJSON(w, http.StatusOK, peers)
	})
	mux.HandleFunc("POST /settings/lan-transfer/cancel", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID string `json:"id"`
		}
		if !decodeJSONRequest(w, r, 4096, &req) {
			return
		}
		if err := relay.Cancel(req.ID); err != nil {
			http.Error(w, "LAN assignment could not be cancelled", http.StatusConflict)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, relay.Snapshot())
	})
	mux.HandleFunc("POST /settings/lan-transfer/move-local", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var req struct {
			IDs []string `json:"ids"`
		}
		if !decodeJSONRequest(w, r, 4096, &req) {
			return
		}
		moved, err := relay.MoveLocal(r.Context(), req.IDs)
		if err != nil {
			if errors.Is(err, lantransfer.ErrLocalMoveUnavailable) {
				http.Error(w, "LAN_MOVE_UNAVAILABLE", http.StatusConflict)
				return
			}
			writeLANImportError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, struct {
			lantransfer.Snapshot
			Moved int `json:"moved"`
		}{Snapshot: relay.Snapshot(), Moved: moved})
	})
	// Only the separate, mutually authenticated LAN listener can reach this
	// route. Neither secureHandler nor the desktop bridge admits it.
	mux.HandleFunc("POST "+lantransfer.ImportPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var assignment lantransfer.Assignment
		if !decodeJSONRequest(w, r, lantransfer.MaxPayload, &assignment) {
			return
		}
		decoded, err := hex.DecodeString(assignment.ID)
		if err != nil || len(decoded) != 16 {
			http.Error(w, "invalid assignment ID", http.StatusBadRequest)
			return
		}
		// Use the authenticated sender to scope the idempotency key.
		peerID := lantransfer.PeerID(r)
		if peerID == "" {
			http.Error(w, "LAN authentication required", http.StatusForbidden)
			return
		}
		if err := dm.AcceptLANImport(r.Context(), peerID+":"+hex.EncodeToString(decoded), assignment.Items, assignment.Paused); err != nil {
			writeLANImportError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, lantransfer.Receipt{ID: assignment.ID, Accepted: true})
	})
}

func writeLANImportError(w http.ResponseWriter, err error) {
	switch {
	case downloader.IsValidationError(err):
		http.Error(w, err.Error(), http.StatusBadRequest)
	case errors.Is(err, downloader.ErrLANImportConflict):
		http.Error(w, "LAN assignment ID conflict", http.StatusConflict)
	case errors.Is(err, downloader.ErrBrowserImportBusy):
		http.Error(w, "assignment queue is busy", http.StatusServiceUnavailable)
	default:
		http.Error(w, "LAN transfer is temporarily unavailable", http.StatusServiceUnavailable)
	}
}

func writeLANOffer(w http.ResponseWriter, id string, err error, response string) {
	if err != nil {
		writeLANImportError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-TrueDown-Assignment", id)
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte(response))
}
