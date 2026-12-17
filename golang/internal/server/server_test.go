package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"beamdrop/internal/ice"
	"beamdrop/internal/signaling"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func readWSMessage(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var msg map[string]any
	if err := conn.ReadJSON(&msg); err != nil {
		t.Fatalf("failed reading ws message: %v", err)
	}
	return msg
}

func readUntilType(t *testing.T, conn *websocket.Conn, targetType string) map[string]any {
	t.Helper()
	for i := 0; i < 10; i++ {
		msg := readWSMessage(t, conn)
		if msg["type"] == targetType {
			return msg
		}
	}
	t.Fatalf("did not receive message type %q", targetType)
	return nil
}

func TestHTTPEndpointsAndEmbeddedAssets(t *testing.T) {
	resolver := ice.NewResolver()
	resolver.HTTPClient = &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			body := `[{"urls":"stun:stun.relay.metered.ca:80"},{"urls":"turn:global.relay.metered.ca:80","username":"u1","credential":"p1"}]`
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader(body)),
			}, nil
		}),
	}

	app := New(Options{
		Port:        3000,
		IceResolver: resolver,
		IceConfig: &ice.Config{
			MeteredDomain: "example.metered.live",
			MeteredAPIKey: "test_key",
		},
	})
	defer app.Hub.Close()

	srv := httptest.NewServer(app.Handler)
	defer srv.Close()

	// Root HTML & security headers
	res, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatalf("GET / failed: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /, got %d", res.StatusCode)
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing X-Content-Type-Options header")
	}

	// Vendor jsQR
	jsRes, err := http.Get(srv.URL + "/vendor/jsQR.js")
	if err != nil {
		t.Fatalf("GET /vendor/jsQR.js failed: %v", err)
	}
	defer jsRes.Body.Close()
	if jsRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /vendor/jsQR.js, got %d", jsRes.StatusCode)
	}

	// Health
	healthRes, err := http.Get(srv.URL + "/api/health")
	if err != nil {
		t.Fatalf("GET /api/health failed: %v", err)
	}
	defer healthRes.Body.Close()
	var health map[string]any
	if err := json.NewDecoder(healthRes.Body).Decode(&health); err != nil {
		t.Fatalf("decode /api/health failed: %v", err)
	}
	if health["status"] != "ok" {
		t.Fatalf("expected health status ok, got %v", health["status"])
	}

	// Config with Metered TURN resolution
	cfgRes, err := http.Get(srv.URL + "/api/config")
	if err != nil {
		t.Fatalf("GET /api/config failed: %v", err)
	}
	defer cfgRes.Body.Close()
	var cfg struct {
		HasTurn    bool         `json:"hasTurn"`
		IceServers []ice.Server `json:"iceServers"`
	}
	if err := json.NewDecoder(cfgRes.Body).Decode(&cfg); err != nil {
		t.Fatalf("decode /api/config failed: %v", err)
	}
	if !cfg.HasTurn || len(cfg.IceServers) != 3 {
		t.Fatalf("expected hasTurn=true and 3 ICE servers (2 STUN + 1 TURN), got hasTurn=%v count=%d", cfg.HasTurn, len(cfg.IceServers))
	}

	// QR SVG
	qrRes, err := http.Get(srv.URL + "/api/qr?text=https://example.com/?pair=ABC123")
	if err != nil {
		t.Fatalf("GET /api/qr failed: %v", err)
	}
	defer qrRes.Body.Close()
	qrBytes, _ := io.ReadAll(qrRes.Body)
	if qrRes.StatusCode != http.StatusOK || !strings.Contains(string(qrBytes), "<svg") {
		t.Fatalf("expected valid SVG QR response, got status=%d body=%q", qrRes.StatusCode, string(qrBytes))
	}

	badQR, err := http.Get(srv.URL + "/api/qr?text=")
	if err != nil {
		t.Fatalf("GET /api/qr empty failed: %v", err)
	}
	badQR.Body.Close()
	if badQR.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on empty qr text, got %d", badQR.StatusCode)
	}
}

func TestSignalingPairingSignalAndRateLimits(t *testing.T) {
	limits := signaling.DefaultRateLimits()
	limits.JoinMax = 2
	limits.JoinWindow = 10 * time.Second

	app := New(Options{
		Port:       3000,
		RateLimits: &limits,
	})
	defer app.Hub.Close()

	srv := httptest.NewServer(app.Handler)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	c1, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c1 failed: %v", err)
	}
	defer c1.Close()

	c2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial c2 failed: %v", err)
	}
	defer c2.Close()

	_ = c1.WriteJSON(map[string]any{
		"type":       "hello",
		"peerId":     "peer_alpha_1111",
		"deviceName": "Laptop",
		"deviceType": "desktop",
	})
	_ = readUntilType(t, c1, "welcome")
	pairMsg := readUntilType(t, c1, "pair-code")
	code, _ := pairMsg["code"].(string)
	if len(code) != 6 {
		t.Fatalf("expected 6-char pair code, got %q", code)
	}

	_ = c2.WriteJSON(map[string]any{
		"type":       "hello",
		"peerId":     "peer_bravo_2222",
		"deviceName": "Phone",
		"deviceType": "mobile",
	})
	_ = readUntilType(t, c2, "welcome")
	_ = readUntilType(t, c2, "pair-code")

	// Pair c2 -> c1
	_ = c2.WriteJSON(map[string]any{
		"type": "join-pair-code",
		"code": code,
	})
	m2 := readUntilType(t, c2, "pair-matched")
	m1 := readUntilType(t, c1, "pair-matched")
	if m2["initiator"] != true || m1["initiator"] != false {
		t.Fatalf("unexpected pair-matched initiator flags: c2=%v c1=%v", m2["initiator"], m1["initiator"])
	}

	// Signal relay
	_ = c2.WriteJSON(map[string]any{
		"type":    "signal",
		"to":      "peer_alpha_1111",
		"payload": map[string]any{"sdp": "fake-offer"},
	})
	sig := readUntilType(t, c1, "signal")
	if sig["from"] != "peer_bravo_2222" {
		t.Fatalf("expected signal from peer_bravo_2222, got %v", sig["from"])
	}

	// Join rate limit triggers on 3rd attempt (JoinMax=2)
	_ = c2.WriteJSON(map[string]any{"type": "join-pair-code", "code": "ZZZZZZ"})
	err1 := readUntilType(t, c2, "pair-error")
	if !strings.Contains(err1["message"].(string), "Invalid") {
		t.Fatalf("expected invalid code on 2nd join, got %v", err1)
	}
	_ = c2.WriteJSON(map[string]any{"type": "join-pair-code", "code": "ZZZZZZ"})
	err2 := readUntilType(t, c2, "pair-error")
	if !strings.Contains(err2["message"].(string), "Too many pairing attempts") {
		t.Fatalf("expected rate limit message on 3rd join, got %v", err2)
	}
}
