package ice

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Server matches WebRTC RTCIceServer JSON shape.
type Server struct {
	URLs       any    `json:"urls"`
	Username   string `json:"username,omitempty"`
	Credential string `json:"credential,omitempty"`
}

// Config reads TURN/STUN settings from environment.
type Config struct {
	TurnURL       string
	TurnUser      string
	TurnPass      string
	MeteredDomain string
	MeteredAPIKey string
}

// ConfigFromEnv loads Config from current OS environment variables.
func ConfigFromEnv() Config {
	return Config{
		TurnURL:       os.Getenv("TURN_URL"),
		TurnUser:      os.Getenv("TURN_USER"),
		TurnPass:      os.Getenv("TURN_PASS"),
		MeteredDomain: os.Getenv("METERED_DOMAIN"),
		MeteredAPIKey: os.Getenv("METERED_API_KEY"),
	}
}

// HasTurnConfigured reports whether either custom TURN or Metered TURN env vars are configured.
func (c Config) HasTurnConfigured() bool {
	return c.TurnURL != "" || (c.MeteredDomain != "" && c.MeteredAPIKey != "")
}

// BuildBaseServers returns the zero-cost Google/Cloudflare STUN servers plus any custom TURN_* entry.
func BuildBaseServers(cfg Config) []Server {
	servers := []Server{
		{URLs: "stun:stun.l.google.com:19302"},
		{URLs: "stun:stun.cloudflare.com:3478"},
	}

	if cfg.TurnURL != "" {
		var urls []string
		for _, part := range strings.Split(cfg.TurnURL, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				urls = append(urls, trimmed)
			}
		}
		if len(urls) > 0 {
			servers = append(servers, Server{
				URLs:       urls,
				Username:   cfg.TurnUser,
				Credential: cfg.TurnPass,
			})
		}
	}

	return servers
}

// Resolver fetches and caches Metered Open Relay TURN servers alongside base STUN/TURN entries.
type Resolver struct {
	HTTPClient *http.Client
	mu         sync.Mutex
	cached     []Server
	expiresAt  time.Time
}

// NewResolver creates an ICE server resolver with a 3-second Metered API timeout.
func NewResolver() *Resolver {
	return &Resolver{
		HTTPClient: &http.Client{Timeout: 3 * time.Second},
	}
}

// Resolve returns base STUN/TURN servers plus cached or freshly fetched Metered TURN servers.
func (r *Resolver) Resolve(ctx context.Context, cfg Config) []Server {
	base := BuildBaseServers(cfg)
	if cfg.MeteredDomain == "" || cfg.MeteredAPIKey == "" {
		return base
	}

	now := time.Now()
	r.mu.Lock()
	if len(r.cached) > 0 && now.Before(r.expiresAt) {
		out := append(make([]Server, 0, len(base)+len(r.cached)), base...)
		out = append(out, r.cached...)
		r.mu.Unlock()
		return out
	}
	r.mu.Unlock()

	domain := strings.TrimPrefix(cfg.MeteredDomain, "https://")
	domain = strings.TrimPrefix(domain, "http://")
	domain = strings.TrimRight(domain, "/")

	endpoint := "https://" + domain + "/api/v1/turn/credentials?apiKey=" + url.QueryEscape(cfg.MeteredAPIKey)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return base
	}

	client := r.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return base
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return base
	}

	var entries []Server
	if err := json.NewDecoder(resp.Body).Decode(&entries); err != nil {
		return base
	}

	var turnOnly []Server
	for _, entry := range entries {
		if containsTurnURL(entry.URLs) {
			turnOnly = append(turnOnly, entry)
		}
	}

	r.mu.Lock()
	r.cached = turnOnly
	r.expiresAt = time.Now().Add(5 * time.Minute)
	r.mu.Unlock()

	out := append(make([]Server, 0, len(base)+len(turnOnly)), base...)
	out = append(out, turnOnly...)
	return out
}

func containsTurnURL(raw any) bool {
	switch v := raw.(type) {
	case string:
		return strings.HasPrefix(v, "turn")
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok && strings.HasPrefix(s, "turn") {
				return true
			}
		}
	case []string:
		for _, s := range v {
			if strings.HasPrefix(s, "turn") {
				return true
			}
		}
	}
	return false
}
