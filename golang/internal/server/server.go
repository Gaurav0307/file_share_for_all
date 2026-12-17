package server

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"strings"
	"time"

	"beamdrop/internal/assets"
	"beamdrop/internal/ice"
	"beamdrop/internal/network"
	"beamdrop/internal/qr"
	"beamdrop/internal/signaling"
)

func init() {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json; charset=utf-8")
	_ = mime.AddExtensionType(".js", "application/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".svg", "image/svg+xml; charset=utf-8")
}

// Options configures the HTTP handler and WebSocket signaling hub.
type Options struct {
	Port        int
	TrustProxy  bool
	UseTLS      bool
	RateLimits  *signaling.RateLimits
	IceResolver *ice.Resolver
	IceConfig   *ice.Config
	PublicFS    fs.FS
	JsQRBytes   []byte
}

// App bundles the HTTP handler and underlying signaling hub for lifecycle control.
type App struct {
	Handler   http.Handler
	Hub       *signaling.Hub
	startedAt time.Time
}

// New constructs the BeamDrop HTTP + WebSocket application.
func New(opts Options) *App {
	pubFS := opts.PublicFS
	if pubFS == nil {
		pubFS = assets.PublicFS()
	}
	jsQR := opts.JsQRBytes
	if len(jsQR) == 0 {
		jsQR = assets.JsQR
	}
	resolver := opts.IceResolver
	if resolver == nil {
		resolver = ice.NewResolver()
	}

	hub := signaling.NewHub(opts.TrustProxy, opts.RateLimits)
	startedAt := time.Now()
	fileServer := http.FileServer(http.FS(pubFS))

	mux := http.NewServeMux()

	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status": "ok",
			"uptime": time.Since(startedAt).Seconds(),
		})
	})

	mux.HandleFunc("/api/config", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		protocol := "http"
		if opts.UseTLS || r.TLS != nil {
			protocol = "https"
		} else if opts.TrustProxy {
			if forwardedProto := r.Header.Get("X-Forwarded-Proto"); forwardedProto != "" {
				protocol = strings.ToLower(strings.TrimSpace(strings.Split(forwardedProto, ",")[0]))
			}
		}

		hostHeader := r.Host
		lanURLs := []string{}
		if network.IsLocalOrLanHost(hostHeader) {
			rawPort := ""
			if _, p, err := net.SplitHostPort(hostHeader); err == nil {
				rawPort = p
			} else if opts.Port > 0 {
				rawPort = fmt.Sprintf("%d", opts.Port)
			}
			omitPort := (protocol == "http" && rawPort == "80") || (protocol == "https" && rawPort == "443")
			portSuffix := ""
			if rawPort != "" && !omitPort {
				portSuffix = ":" + rawPort
			}
			for _, entry := range network.GetLanAddresses() {
				lanURLs = append(lanURLs, fmt.Sprintf("%s://%s%s", protocol, entry.Address, portSuffix))
			}
		}

		cfg := ice.ConfigFromEnv()
		if opts.IceConfig != nil {
			cfg = *opts.IceConfig
		}
		iceServers := resolver.Resolve(r.Context(), cfg)

		writeJSON(w, http.StatusOK, map[string]any{
			"iceServers": iceServers,
			"lanUrls":    lanURLs,
			"hasTurn":    cfg.HasTurnConfigured(),
		})
	})

	mux.HandleFunc("/api/qr", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		text := strings.TrimSpace(r.URL.Query().Get("text"))
		if text == "" || len(text) > 512 {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": `Query parameter "text" must be 1-512 characters.`,
			})
			return
		}
		svg, err := qr.RenderSVG(text)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{
				"error": "Failed to generate QR code",
			})
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(svg))
	})

	mux.HandleFunc("/vendor/jsQR.js", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(jsQR)
		}
	})

	mux.HandleFunc("/ws", hub.ServeWS)

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, ".html") || r.URL.Path == "/sw.js" {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fileServer.ServeHTTP(w, r)
	})

	secured := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		mux.ServeHTTP(w, r)
	})

	return &App{
		Handler:   secured,
		Hub:       hub,
		startedAt: startedAt,
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
