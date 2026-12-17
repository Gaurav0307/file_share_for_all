package signaling

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"beamdrop/internal/network"
)

const (
	pairCodeAlphabet  = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
	pairCodeLength    = 6
	pairCodeTTL       = 15 * time.Minute
	heartbeatInterval = 25 * time.Second
	pongWait          = 60 * time.Second
	maxPayloadBytes   = 512 * 1024
)

var peerIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,64}$`)

// RateLimits configures sliding-window limits for WebSocket connections and messages.
type RateLimits struct {
	MaxConnectionsPerIP int
	JoinMax             int
	JoinWindow          time.Duration
	CodeMax             int
	CodeWindow          time.Duration
	SignalMax           int
	SignalWindow        time.Duration
}

// DefaultRateLimits returns defaults matching server/signaling.js.
func DefaultRateLimits() RateLimits {
	return RateLimits{
		MaxConnectionsPerIP: 50,
		JoinMax:             12,
		JoinWindow:          time.Minute,
		CodeMax:             12,
		CodeWindow:          time.Minute,
		SignalMax:           240,
		SignalWindow:        10 * time.Second,
	}
}

// SlidingWindowLimiter enforces a per-key sliding-window request limit.
type SlidingWindowLimiter struct {
	mu          sync.Mutex
	maxRequests int
	window      time.Duration
	buckets     map[string][]time.Time
}

// NewSlidingWindowLimiter creates a new thread-safe SlidingWindowLimiter.
func NewSlidingWindowLimiter(maxRequests int, window time.Duration) *SlidingWindowLimiter {
	return &SlidingWindowLimiter{
		maxRequests: maxRequests,
		window:      window,
		buckets:     make(map[string][]time.Time),
	}
}

// Allow records a hit at now and returns true if within the allowed quota.
func (l *SlidingWindowLimiter) Allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	cutoff := now.Add(-l.window)
	list := l.buckets[key]
	idx := 0
	for idx < len(list) && !list[idx].After(cutoff) {
		idx++
	}
	if idx > 0 {
		list = append([]time.Time(nil), list[idx:]...)
	}
	if len(list) >= l.maxRequests {
		l.buckets[key] = list
		return false
	}
	list = append(list, now)
	l.buckets[key] = list
	return true
}

// Prune evicts expired entries across all keys.
func (l *SlidingWindowLimiter) Prune(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()

	cutoff := now.Add(-l.window)
	for key, list := range l.buckets {
		idx := 0
		for idx < len(list) && !list[idx].After(cutoff) {
			idx++
		}
		if idx >= len(list) {
			delete(l.buckets, key)
		} else if idx > 0 {
			l.buckets[key] = append([]time.Time(nil), list[idx:]...)
		}
	}
}

type pairCodeEntry struct {
	peerID    string
	expiresAt time.Time
}

type publicPeer struct {
	PeerID     string `json:"peerId"`
	DeviceName string `json:"deviceName"`
	DeviceType string `json:"deviceType"`
	Via        string `json:"via"`
}

type peerClient struct {
	ws          *websocket.Conn
	writeMu     sync.Mutex
	clientIP    string
	peerID      string
	deviceName  string
	deviceType  string
	pairCode    string
	pairedPeers map[string]struct{}
}

func (c *peerClient) send(payload any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.ws.WriteJSON(payload)
}

func (c *peerClient) ping() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(10*time.Second))
}

func (c *peerClient) closeWithPolicyError(reason string) {
	c.writeMu.Lock()
	_ = c.ws.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.ClosePolicyViolation, reason),
		time.Now().Add(2*time.Second),
	)
	c.writeMu.Unlock()
	_ = c.ws.Close()
}

func (c *peerClient) publicInfo() publicPeer {
	return publicPeer{
		PeerID:     c.peerID,
		DeviceName: c.deviceName,
		DeviceType: c.deviceType,
		Via:        "paired",
	}
}

// Hub manages WebSocket peers, pairing codes, and encrypted WebRTC signal forwarding.
type Hub struct {
	trustProxy    bool
	limits        RateLimits
	upgrader      websocket.Upgrader
	mu            sync.Mutex
	peers         map[string]*peerClient
	pairCodes     map[string]pairCodeEntry
	connsByIP     map[string]int
	allClients    map[*peerClient]struct{}
	joinLimiter   *SlidingWindowLimiter
	codeLimiter   *SlidingWindowLimiter
	signalLimiter *SlidingWindowLimiter
	stopCh        chan struct{}
	stopOnce      sync.Once
}

// NewHub constructs a new signaling Hub and starts its background heartbeat/pruner loop.
func NewHub(trustProxy bool, customLimits *RateLimits) *Hub {
	limits := DefaultRateLimits()
	if customLimits != nil {
		if customLimits.MaxConnectionsPerIP > 0 {
			limits.MaxConnectionsPerIP = customLimits.MaxConnectionsPerIP
		}
		if customLimits.JoinMax > 0 {
			limits.JoinMax = customLimits.JoinMax
		}
		if customLimits.JoinWindow > 0 {
			limits.JoinWindow = customLimits.JoinWindow
		}
		if customLimits.CodeMax > 0 {
			limits.CodeMax = customLimits.CodeMax
		}
		if customLimits.CodeWindow > 0 {
			limits.CodeWindow = customLimits.CodeWindow
		}
		if customLimits.SignalMax > 0 {
			limits.SignalMax = customLimits.SignalMax
		}
		if customLimits.SignalWindow > 0 {
			limits.SignalWindow = customLimits.SignalWindow
		}
	}

	h := &Hub{
		trustProxy: trustProxy,
		limits:     limits,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  8192,
			WriteBufferSize: 8192,
			CheckOrigin:     func(_ *http.Request) bool { return true },
		},
		peers:         make(map[string]*peerClient),
		pairCodes:     make(map[string]pairCodeEntry),
		connsByIP:     make(map[string]int),
		allClients:    make(map[*peerClient]struct{}),
		joinLimiter:   NewSlidingWindowLimiter(limits.JoinMax, limits.JoinWindow),
		codeLimiter:   NewSlidingWindowLimiter(limits.CodeMax, limits.CodeWindow),
		signalLimiter: NewSlidingWindowLimiter(limits.SignalMax, limits.SignalWindow),
		stopCh:        make(chan struct{}),
	}

	go h.heartbeatLoop()
	return h
}

// Close terminates all active sockets and stops background maintenance.
func (h *Hub) Close() {
	h.stopOnce.Do(func() {
		close(h.stopCh)
		h.mu.Lock()
		clients := make([]*peerClient, 0, len(h.allClients))
		for c := range h.allClients {
			clients = append(clients, c)
		}
		h.mu.Unlock()
		for _, c := range clients {
			_ = c.ws.Close()
		}
	})
}

func (h *Hub) heartbeatLoop() {
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()

	for {
		select {
		case <-h.stopCh:
			return
		case now := <-ticker.C:
			h.joinLimiter.Prune(now)
			h.codeLimiter.Prune(now)
			h.signalLimiter.Prune(now)

			h.mu.Lock()
			clients := make([]*peerClient, 0, len(h.allClients))
			for c := range h.allClients {
				clients = append(clients, c)
			}
			h.mu.Unlock()

			for _, c := range clients {
				if err := c.ping(); err != nil {
					_ = c.ws.Close()
				}
			}
		}
	}
}

// ServeWS handles incoming WebSocket signaling connections at /ws.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}

	clientIP := network.GetClientIP(r, h.trustProxy)
	client := &peerClient{
		ws:          conn,
		clientIP:    clientIP,
		pairedPeers: make(map[string]struct{}),
	}

	h.mu.Lock()
	active := h.connsByIP[clientIP]
	if active >= h.limits.MaxConnectionsPerIP {
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":    "error",
			"message": "Too many connections from your network.",
		})
		client.closeWithPolicyError("Connection limit exceeded")
		return
	}
	h.connsByIP[clientIP] = active + 1
	h.allClients[client] = struct{}{}
	h.mu.Unlock()

	defer h.cleanupClient(client)

	conn.SetReadLimit(maxPayloadBytes)
	_ = conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))
		if msgType != websocket.TextMessage {
			continue
		}
		h.handleMessage(client, data)
	}
}

func (h *Hub) cleanupClient(client *peerClient) {
	_ = client.ws.Close()

	type outbound struct {
		target  *peerClient
		payload any
	}
	var broadcasts []outbound

	h.mu.Lock()
	delete(h.allClients, client)
	if count := h.connsByIP[client.clientIP]; count <= 1 {
		delete(h.connsByIP, client.clientIP)
	} else {
		h.connsByIP[client.clientIP] = count - 1
	}

	if client.peerID != "" {
		if current := h.peers[client.peerID]; current == client {
			affected := h.removePeerLocked(client.peerID)
			for _, id := range affected {
				if p := h.peers[id]; p != nil {
					broadcasts = append(broadcasts, outbound{
						target: p,
						payload: map[string]any{
							"type":  "peers-update",
							"peers": h.visiblePeersLocked(p),
						},
					})
				}
			}
		}
	}
	h.mu.Unlock()

	for _, out := range broadcasts {
		_ = out.target.send(out.payload)
	}
}

func (h *Hub) removePeerLocked(peerID string) []string {
	peer := h.peers[peerID]
	if peer == nil {
		return nil
	}
	delete(h.peers, peerID)
	if peer.pairCode != "" {
		delete(h.pairCodes, peer.pairCode)
	}
	var affected []string
	for otherID := range peer.pairedPeers {
		if other := h.peers[otherID]; other != nil {
			delete(other.pairedPeers, peerID)
			affected = append(affected, otherID)
		}
	}
	return affected
}

func (h *Hub) visiblePeersLocked(target *peerClient) []publicPeer {
	visible := make([]publicPeer, 0, len(target.pairedPeers))
	for pairedID := range target.pairedPeers {
		if pairedID == target.peerID {
			continue
		}
		if other := h.peers[pairedID]; other != nil {
			visible = append(visible, other.publicInfo())
		}
	}
	return visible
}

func (h *Hub) cleanupExpiredPairCodesLocked(now time.Time) {
	for code, entry := range h.pairCodes {
		if !entry.expiresAt.After(now) || h.peers[entry.peerID] == nil {
			delete(h.pairCodes, code)
		}
	}
}

func (h *Hub) issuePairCodeLocked(peer *peerClient, now time.Time) (string, int64) {
	h.cleanupExpiredPairCodesLocked(now)
	if peer.pairCode != "" {
		delete(h.pairCodes, peer.pairCode)
	}
	code := generatePairCode()
	for {
		if _, exists := h.pairCodes[code]; !exists {
			break
		}
		code = generatePairCode()
	}
	expiresAt := now.Add(pairCodeTTL)
	peer.pairCode = code
	h.pairCodes[code] = pairCodeEntry{peerID: peer.peerID, expiresAt: expiresAt}
	return code, expiresAt.UnixMilli()
}

type incomingMessage struct {
	Type           string          `json:"type"`
	PeerID         string          `json:"peerId"`
	DeviceName     string          `json:"deviceName"`
	DeviceType     string          `json:"deviceType"`
	KnownPairedIDs []string        `json:"knownPairedIds"`
	Code           string          `json:"code"`
	To             string          `json:"to"`
	Payload        json.RawMessage `json:"payload"`
}

func (h *Hub) handleMessage(client *peerClient, raw []byte) {
	var msg incomingMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		_ = client.send(map[string]any{
			"type":    "error",
			"message": "Invalid JSON payload",
		})
		return
	}
	if msg.Type == "" {
		return
	}

	if msg.Type == "ping" {
		_ = client.send(map[string]any{
			"type": "pong",
			"ts":   time.Now().UnixMilli(),
		})
		return
	}

	if msg.Type == "hello" {
		h.handleHello(client, msg)
		return
	}

	h.mu.Lock()
	registered := client.peerID != "" && h.peers[client.peerID] == client
	h.mu.Unlock()
	if !registered {
		_ = client.send(map[string]any{
			"type":    "error",
			"message": "Register with hello first",
		})
		return
	}

	switch msg.Type {
	case "update-profile":
		h.handleUpdateProfile(client, msg)
	case "create-pair-code":
		if !h.codeLimiter.Allow(client.clientIP, time.Now()) {
			_ = client.send(map[string]any{
				"type":    "error",
				"message": "Too many pairing code refreshes. Please wait a moment.",
			})
			return
		}
		h.mu.Lock()
		code, expiresAt := h.issuePairCodeLocked(client, time.Now())
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":      "pair-code",
			"code":      code,
			"expiresAt": expiresAt,
		})
	case "join-pair-code":
		h.handleJoinPairCode(client, msg)
	case "unpair":
		h.handleUnpair(client, msg)
	case "signal":
		h.handleSignal(client, msg)
	}
}

func (h *Hub) handleHello(client *peerClient, msg incomingMessage) {
	peerID := sanitizePeerID(msg.PeerID)
	if peerID == "" {
		peerID = randomUUID()
	}

	deviceName := sanitizeText(msg.DeviceName, 40, "Device")
	deviceType := sanitizeText(msg.DeviceType, 20, "desktop")

	type outbound struct {
		target  *peerClient
		payload any
	}
	var broadcasts []outbound
	var staleToClose *peerClient

	h.mu.Lock()
	if stale := h.peers[peerID]; stale != nil && stale != client {
		for id := range stale.pairedPeers {
			client.pairedPeers[id] = struct{}{}
		}
		if stale.pairCode != "" {
			delete(h.pairCodes, stale.pairCode)
		}
		staleToClose = stale
	}

	client.peerID = peerID
	client.deviceName = deviceName
	client.deviceType = deviceType
	h.peers[peerID] = client

	limit := len(msg.KnownPairedIDs)
	if limit > 20 {
		limit = 20
	}
	for _, rawID := range msg.KnownPairedIDs[:limit] {
		validID := sanitizePeerID(rawID)
		if validID != "" && validID != peerID {
			if other := h.peers[validID]; other != nil {
				client.pairedPeers[validID] = struct{}{}
				other.pairedPeers[peerID] = struct{}{}
			}
		}
	}

	code, expiresAt := h.issuePairCodeLocked(client, time.Now())

	broadcastIDs := make([]string, 0, 1+len(client.pairedPeers))
	broadcastIDs = append(broadcastIDs, peerID)
	for id := range client.pairedPeers {
		broadcastIDs = append(broadcastIDs, id)
	}
	for _, id := range broadcastIDs {
		if p := h.peers[id]; p != nil {
			broadcasts = append(broadcasts, outbound{
				target: p,
				payload: map[string]any{
					"type":  "peers-update",
					"peers": h.visiblePeersLocked(p),
				},
			})
		}
	}
	h.mu.Unlock()

	if staleToClose != nil {
		_ = staleToClose.ws.Close()
	}

	_ = client.send(map[string]any{
		"type":       "welcome",
		"peerId":     peerID,
		"deviceName": deviceName,
		"deviceType": deviceType,
	})
	_ = client.send(map[string]any{
		"type":      "pair-code",
		"code":      code,
		"expiresAt": expiresAt,
	})
	for _, out := range broadcasts {
		_ = out.target.send(out.payload)
	}
}

func (h *Hub) handleUpdateProfile(client *peerClient, msg incomingMessage) {
	type outbound struct {
		target  *peerClient
		payload any
	}
	var broadcasts []outbound

	h.mu.Lock()
	client.deviceName = sanitizeText(msg.DeviceName, 40, client.deviceName)
	client.deviceType = sanitizeText(msg.DeviceType, 20, client.deviceType)
	for id := range client.pairedPeers {
		if p := h.peers[id]; p != nil {
			broadcasts = append(broadcasts, outbound{
				target: p,
				payload: map[string]any{
					"type":  "peers-update",
					"peers": h.visiblePeersLocked(p),
				},
			})
		}
	}
	h.mu.Unlock()

	for _, out := range broadcasts {
		_ = out.target.send(out.payload)
	}
}

func (h *Hub) handleJoinPairCode(client *peerClient, msg incomingMessage) {
	code := normalizePairCode(msg.Code)
	if !h.joinLimiter.Allow(client.clientIP, time.Now()) {
		_ = client.send(map[string]any{
			"type":    "pair-error",
			"code":    code,
			"message": "Too many pairing attempts. Please wait a minute.",
		})
		return
	}

	h.mu.Lock()
	h.cleanupExpiredPairCodesLocked(time.Now())
	entry, ok := h.pairCodes[code]
	if !ok {
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":    "pair-error",
			"code":    code,
			"message": "Invalid or expired pairing code.",
		})
		return
	}
	if entry.peerID == client.peerID {
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":    "pair-error",
			"code":    code,
			"message": "Cannot pair a device with itself.",
		})
		return
	}
	target := h.peers[entry.peerID]
	if target == nil {
		delete(h.pairCodes, code)
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":    "pair-error",
			"code":    code,
			"message": "Target device is offline.",
		})
		return
	}

	client.pairedPeers[target.peerID] = struct{}{}
	target.pairedPeers[client.peerID] = struct{}{}

	clientPeers := h.visiblePeersLocked(client)
	targetPeers := h.visiblePeersLocked(target)
	clientInfo := client.publicInfo()
	targetInfo := target.publicInfo()
	h.mu.Unlock()

	_ = client.send(map[string]any{
		"type":  "peers-update",
		"peers": clientPeers,
	})
	_ = target.send(map[string]any{
		"type":  "peers-update",
		"peers": targetPeers,
	})
	_ = client.send(map[string]any{
		"type":      "pair-matched",
		"peer":      targetInfo,
		"initiator": true,
	})
	_ = target.send(map[string]any{
		"type":      "pair-matched",
		"peer":      clientInfo,
		"initiator": false,
	})
}

func (h *Hub) handleUnpair(client *peerClient, msg incomingMessage) {
	targetID := sanitizePeerID(msg.PeerID)
	if targetID == "" {
		return
	}

	var other *peerClient
	var otherPeers []publicPeer

	h.mu.Lock()
	delete(client.pairedPeers, targetID)
	if p := h.peers[targetID]; p != nil {
		delete(p.pairedPeers, client.peerID)
		other = p
		otherPeers = h.visiblePeersLocked(p)
	}
	selfPeers := h.visiblePeersLocked(client)
	h.mu.Unlock()

	if other != nil {
		_ = other.send(map[string]any{
			"type":   "unpaired",
			"peerId": client.peerID,
		})
		_ = other.send(map[string]any{
			"type":  "peers-update",
			"peers": otherPeers,
		})
	}
	_ = client.send(map[string]any{
		"type":   "unpaired",
		"peerId": targetID,
	})
	_ = client.send(map[string]any{
		"type":  "peers-update",
		"peers": selfPeers,
	})
}

func (h *Hub) handleSignal(client *peerClient, msg incomingMessage) {
	if !h.signalLimiter.Allow(client.peerID, time.Now()) {
		_ = client.send(map[string]any{
			"type":    "error",
			"message": "Signaling rate limit exceeded. Please wait briefly.",
		})
		return
	}

	toID := sanitizePeerID(msg.To)
	if toID == "" {
		return
	}

	h.mu.Lock()
	target := h.peers[toID]
	if target == nil {
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":   "peer-offline",
			"peerId": toID,
		})
		return
	}
	_, leftPaired := client.pairedPeers[toID]
	_, rightPaired := target.pairedPeers[client.peerID]
	if !leftPaired && !rightPaired {
		h.mu.Unlock()
		_ = client.send(map[string]any{
			"type":    "error",
			"message": "Peers must be paired to signal.",
		})
		return
	}
	fromID := client.peerID
	h.mu.Unlock()

	var payload any
	if len(msg.Payload) > 0 {
		payload = msg.Payload
	}
	_ = target.send(map[string]any{
		"type":    "signal",
		"from":    fromID,
		"payload": payload,
	})
}

func generatePairCode() string {
	var b strings.Builder
	b.Grow(pairCodeLength)
	max := big.NewInt(int64(len(pairCodeAlphabet)))
	for i := 0; i < pairCodeLength; i++ {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			b.WriteByte(pairCodeAlphabet[i%len(pairCodeAlphabet)])
			continue
		}
		b.WriteByte(pairCodeAlphabet[n.Int64()])
	}
	return b.String()
}

func sanitizeText(value string, maxLen int, fallback string) string {
	var cleaned strings.Builder
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			continue
		}
		cleaned.WriteRune(r)
	}
	trimmed := strings.TrimSpace(cleaned.String())
	if trimmed == "" {
		return fallback
	}
	runes := []rune(trimmed)
	if len(runes) > maxLen {
		return string(runes[:maxLen])
	}
	return trimmed
}

func sanitizePeerID(value string) string {
	trimmed := strings.TrimSpace(value)
	if peerIDRe.MatchString(trimmed) {
		return trimmed
	}
	return ""
}

func normalizePairCode(code string) string {
	upper := strings.ToUpper(code)
	var b strings.Builder
	for i := 0; i < len(upper) && b.Len() < 12; i++ {
		c := upper[i]
		if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			b.WriteByte(c)
		}
	}
	return b.String()
}

func randomUUID() string {
	var buf [16]byte
	_, _ = rand.Read(buf[:])
	buf[6] = (buf[6] & 0x0f) | 0x40
	buf[8] = (buf[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", buf[0:4], buf[4:6], buf[6:8], buf[8:10], buf[10:16])
}
