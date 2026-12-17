<div align="center">

<img src="public/icons/icon-192.png" alt="BeamDrop Logo" width="84" height="84" />

# BeamDrop

**Zero-install, end-to-end encrypted P2P file, folder, and clipboard sharing PWA over Wi-Fi or the Internet.**

[![Node.js](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Go](https://img.shields.io/badge/Go-Single%20Binary-00ADD8?style=for-the-badge&logo=go&logoColor=white)](golang/README.md)
[![WebRTC](https://img.shields.io/badge/WebRTC-DataChannel-FF6F00?style=for-the-badge&logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Encryption](https://img.shields.io/badge/E2EE-ECDH%20P--256%20%2B%20AES--256--GCM-6366F1?style=for-the-badge)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)
[![PWA](https://img.shields.io/badge/PWA-Mobile--First-0EA5E9?style=for-the-badge)](https://web.dev/progressive-web-apps/)
[![Zero Bandwidth](https://img.shields.io/badge/Server%20File%20Bandwidth-0%20Bytes-10B981?style=for-the-badge)](#architecture)

<p>
  <a href="#features">Features</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#security">Security</a> •
  <a href="#project-structure">Project Structure</a> •
  <a href="#testing">Testing</a>
</p>

</div>

---

## ✨ Overview

**BeamDrop** lets you beam files, nested folders, and clipboard snippets directly between phones, tablets, and desktops without accounts, cloud uploads, or native app installs.

- **Same Wi-Fi or Across the Internet:** Automatically negotiates the fastest path (`Direct Wi-Fi / LAN` → `Direct P2P (Internet)` → optional `Encrypted Relay (TURN)`).
- **Zero Server Storage or File Bandwidth:** Choose either the **Node.js** server or the standalone **Go single-binary** (`golang/`). The server only handles WebSocket pairing/signaling and QR generation—**file bytes never touch the server**.
- **Built for Large Transfers & Real Networks:** Streams 64 KB chunks with WebRTC `bufferedAmount` backpressure, disk-backed **OPFS / IndexedDB** storage, and byte-exact pause/resume across disconnects or reloads.

---

<a id="features"></a>

## 🚀 Features

### 🔗 Pairing & P2P Connectivity
- **Private Pairing-First Discovery:** Devices stay hidden until explicitly paired via a **6-character code** or **QR code** (`?pair=CODE`), with a built-in camera QR scanner (`BarcodeDetector` + `jsQR`).
- **Live Route & ICE Diagnostics (`🩺`):** Inspect active connection state, ICE gathering/candidate types, SCTP max message size, dynamic chunk sizing, storage mode, and E2EE cipher suite directly in-app.
- **Automatic Network Change Recovery:** Re-evaluates routes on network changes and offers one-tap **Reconnect**, **Disconnect**, and **Remove** controls per paired device.
- **Signaling Rate Limiting:** Built-in sliding-window rate limits per IP and peer (`server/signaling.js` / `golang/internal/signaling`) protect pairing code generation, join attempts, and WebRTC signaling relays.

### 📁 Files, Folders & Multi-Device Broadcast
- **Multiple Files & Nested Folders:** Pick files via File System Access (`showOpenFilePicker`) or `<input type="file">`, or drag-and-drop / select full folder hierarchies (`webkitGetAsEntry` / `showDirectoryPicker`).
- **Multi-Device Broadcast:** Select one or multiple paired peers (`Select All`) to send files or clipboard messages simultaneously.
- **Receiver Confirmation Modal:** Shows sender identity, safety fingerprint, file/folder tree, total size, and optional password prompt with **Accept & Save**, **Save to Folder…**, or **Decline**.
- **Inline Preview Before Saving:** Preview received images, video, audio, PDFs, and text files directly inside the app, download individual items, or export bundles as a `.zip`.

### ⚡ Speed, Streaming & Resume
- **Disk-Backed Streaming (OPFS + IndexedDB):** Streams chunks to the Origin Private File System (with IndexedDB fallback) so multi-gigabyte transfers don't exhaust browser RAM.
- **Resumable Transfers (Receiver & Sender):** Verifies resume offsets via **SHA-256 tail-chunk hashes** and persists `FileSystemFileHandle`s on supported browsers so senders can even resume after a tab reload.
- **Real-Time Telemetry:** Live overall progress bar, bytes transferred, smoothed transfer rate, and ETA.

### 🔐 Security, Clipboard & Mobile PWA
- **End-to-End Encryption:** Automatic per-session **ECDH (P-256) + HKDF-SHA256 + AES-256-GCM** encryption with a verifiable **Safety Fingerprint** (plus a pure-JS PBKDF2/HMAC fallback when testing over plain HTTP LAN).
- **Optional Password Protection:** Lock specific transfers with **PBKDF2-SHA256 + AES-256-GCM**, verified locally on the receiver before streaming starts.
- **E2EE Clipboard & Link Sharing:** Share text snippets, OTPs, code blocks, or URLs over the encrypted control channel with one-tap **Paste & Send**, **Copy**, and safe `http(s)://` **Open Link** actions.
- **Mobile-First PWA:** Responsive bottom-tab mobile layout, dark/light theme toggle, optional chime & vibration alerts (`🔔`), offline app-shell caching (`sw.js`), and Android **Web Share Target** integration.

---

<a id="quick-start"></a>

## 🛠️ Quick Start

You can run BeamDrop with **Node.js** or as a **standalone Go single binary** (all web & PWA assets embedded—zero external files needed at runtime).

### Option A — Node.js

#### Prerequisites
- **Node.js 20+** (uses ESM and native `node --test`; `process.loadEnvFile` loads `.env` automatically when present)
- **OpenSSL** (optional, used by `npm run start:https` to generate local LAN TLS certs)

```bash
git clone <your-repo-url>
cd file_share_for_all
npm install
npm start
```

Open **`http://localhost:3000`** in your browser. The terminal also prints your local Wi-Fi URLs (for example `http://192.168.1.x:3000`), and the header **Wi-Fi QR button** displays a scannable QR code so phones on the same network can join immediately.

#### Local HTTPS on Wi-Fi (Recommended for Phones)

Browsers require a Secure Context (`https://` or `http://localhost`) for WebCrypto `crypto.subtle`, Camera QR scanning, and PWA installation. To unlock all features over LAN Wi-Fi:

```bash
npm run start:https
```

This automatically generates a self-signed certificate in `.certs/` (with `localhost`, `127.0.0.1`, and your active LAN IPv4 addresses as SANs) and starts the server over HTTPS. Accept the browser warning once on your phone to enable full WebCrypto E2EE, camera QR scanning, and PWA install.

#### Available NPM Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start HTTP (or HTTPS if `SSL_KEY`/`SSL_CERT` or `HTTPS=true` are set) |
| `npm run start:https` | Auto-generate `.certs/` via OpenSSL and start HTTPS server |
| `npm run dev` | Start with Node's `--watch` file reloader |
| `npm test` | Run the full Node.js unit & integration test suite |

### Option B — Go Single Binary (`golang/`)

Run a prebuilt standalone executable with all frontend assets (`public/` + `jsQR.js`) compiled inside—no `node_modules/` or `public/` directory needed at runtime:

```bash
# Run directly from anywhere
./golang/beamdrop

# Or with pure-Go self-signed HTTPS (no OpenSSL required)
./golang/beamdrop --https
```

To rebuild or cross-compile from source (requires **Go 1.25+**; see [golang/README.md](golang/README.md)):

```bash
cd golang
./sync-assets.sh                              # If ../public/ changed
CGO_ENABLED=0 go build -ldflags="-s -w" -o beamdrop .
```

---

<a id="architecture"></a>

## 🏗️ Architecture

```
┌───────────────────────────┐              WebSocket (/ws)              ┌───────────────────────────┐
│        Sender Peer        │◄────────── SDP / ICE / Pairing ──────────►│  Node.js / Go Signaling   │
│                           │                                           │   (No file bytes pass     │
│  FileSystemFileHandle /   │            WebSocket (/ws)                │    through this server)   │
│  Blob ──► 64 KB Chunks    │◄────────── SDP / ICE / Pairing ──────────►│                           │
│  AES-256-GCM Encrypted    │                                           └───────────────────────────┘
└─────────────┬─────────────┘
              │
              │   Direct P2P WebRTC DataChannel (DTLS + E2EE App Layer)
              │   LAN Host ──► STUN Reflexive ──► Optional TURN Relay
              ▼
┌───────────────────────────┐
│       Receiver Peer       │
│  OPFS / IndexedDB Stream  │
│  SHA-256 Tail Resume      │
└───────────────────────────┘
```

---

<a id="configuration"></a>

## ⚙️ Configuration

Copy `.env.example` to `.env` to customize ports, reverse proxy behavior, TLS certificates, or free TURN relays:

```bash
cp .env.example .env
```

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | Server port | `3000` |
| `HOST` | Network bind address | `0.0.0.0` |
| `HTTPS` | Set `true` to auto-generate & use `.certs/` TLS certificates | `false` |
| `SSL_KEY` / `SSL_CERT` | Custom TLS private key & certificate paths (overrides auto-cert) | unset |
| `TRUST_PROXY` | Set `true` behind Nginx, Cloudflare, or Render to honor `X-Forwarded-For` | `false` |
| `METERED_DOMAIN` | Optional [Metered Open Relay](https://www.metered.ca/tools/openrelay/) domain (free 20 GB/mo, no card) | unset |
| `METERED_API_KEY` | Metered TURN REST API key (cached server-side for 5 min) | unset |
| `TURN_URL` | Optional custom `turn:` / `turns:` URLs (comma-separated, e.g. `coturn`) | unset |
| `TURN_USER` / `TURN_PASS` | Credentials for custom `TURN_URL` | unset |

> **Zero-Cost Internet P2P:** By default, BeamDrop includes public **Google** (`stun.l.google.com:19302`) and **Cloudflare** (`stun.cloudflare.com:3478`) STUN servers at zero cost. Adding free Metered TURN credentials or your own `coturn` instance ensures connectivity even across strict symmetric mobile carrier NATs.

---

<a id="security"></a>

## 🛡️ Security & Encryption

1. **Per-Session End-to-End Encryption:** Peers exchange ephemeral **ECDH P-256** public keys over the signaling channel, derive a shared session key via **HKDF-SHA256**, and encrypt transfer traffic with **AES-256-GCM**—generating a visual **Safety Fingerprint** to verify against MitM attacks.
2. **Optional Transfer Passwords:** When enabled by the sender, metadata/files require a local **PBKDF2-SHA256 + AES-256-GCM** challenge verification before the receiver unlocks the transfer.
3. **Hardened HTTP & WebSocket Layer:** Sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, disables `X-Powered-By`, and enforces sliding-window WebSocket rate limits on connection count, pairing codes, join attempts, and signaling messages.

---

## 🌐 HTTP & WebSocket Endpoints

| Endpoint | Method / Protocol | Description |
|---|---|---|
| `/api/health` | `GET` | Health status and process uptime |
| `/api/config` | `GET` | Returns ICE servers (`iceServers`), LAN URLs (for local hosts), and `hasTurn` flag |
| `/api/qr?text=...` | `GET` | Generates an inline SVG QR code (`1–512` chars) |
| `/vendor/jsQR.js` | `GET` | Serves bundled `jsQR` fallback for browsers without native `BarcodeDetector` |
| `/ws` | `WebSocket` | Real-time device registration, pairing codes, and WebRTC signaling |

---

<a id="project-structure"></a>

## 📂 Project Structure

```text
file_share_for_all/
├── golang/                   # Standalone single-binary Go edition (see golang/README.md)
│   ├── internal/
│   │   ├── assets/           # Embedded public/ web files & vendor/jsQR.js
│   │   ├── cert/             # Pure-Go ECDSA self-signed TLS generator
│   │   ├── env/              # Optional .env loader
│   │   ├── ice/              # STUN/TURN & Metered Open Relay resolver
│   │   ├── network/          # LAN interface & proxy IP helpers
│   │   ├── qr/               # SVG QR code renderer
│   │   ├── server/           # HTTP router, security headers & static handler
│   │   └── signaling/        # WebSocket hub & SlidingWindowLimiter
│   ├── main.go               # Binary entrypoint (--port, --host, --https, --version)
│   ├── sync-assets.sh        # Syncs ../public and jsQR.js before rebuilding
│   └── beamdrop              # Compiled standalone Linux binary
├── public/
│   ├── css/styles.css          # Responsive mobile-first UI & dark/light themes
│   ├── icons/                  # PWA app icons (SVG, 192px, 512px)
│   ├── js/
│   │   ├── app.js              # UI controller, pairing flows, previews, diagnostics, alerts
│   │   ├── crypto.js           # ECDH P-256, HKDF, AES-256-GCM, PBKDF2 & safety fingerprints
│   │   ├── qr.js               # QR camera scanner (BarcodeDetector + jsQR fallback)
│   │   ├── storage.js          # OPFS + IndexedDB (v2) chunk & FileSystemFileHandle persistence
│   │   ├── transfer.js         # Chunked streaming, SHA-256 tail resume, zip & preview assembly
│   │   ├── webrtc.js           # RTCPeerConnection management, ICE route inspection & stats
│   │   └── zip.js              # Zero-dependency client-side ZIP builder
│   ├── index.html              # App shell, modals (confirm, QR, preview, diagnostics)
│   ├── manifest.webmanifest    # PWA manifest + Web Share Target config
│   └── sw.js                   # Service worker offline shell cache
├── server/
│   ├── app.js                  # Express app, ICE/Metered TURN resolver, static & QR routes
│   ├── https.js                # OpenSSL self-signed LAN certificate generator
│   ├── index.js                # HTTP/HTTPS bootstrap & LAN URL banner
│   ├── network.js              # Local network interface discovery & subnet helpers
│   └── signaling.js            # WebSocket pairing rooms, signal relay & SlidingWindowLimiter
├── tests/
│   ├── crypto_zip.test.js      # E2EE key derivation, AES-GCM, password lock & ZIP tests
│   ├── network.test.js         # LAN discovery & host matching tests
│   ├── signaling.test.js       # Pairing codes, WS relay, rate limiting & HTTPS cert tests
│   └── transfer_pipeline.test.js # Chunking, pause/resume, sender handle & preview blob tests
├── .env.example                # Environment template
└── package.json                # Dependencies (express, ws, qrcode, jsqr) & npm scripts
```

---

<a id="testing"></a>

## 🧪 Testing

Run the Node.js unit & integration suite:

```bash
npm test
node --check server/*.js public/js/*.js public/sw.js
```

Run the Go unit & integration suite:

```bash
cd golang && go test -v ./...
```

---

## 💡 Troubleshooting

- **Camera QR scanner or PWA Install button doesn't appear on mobile over Wi-Fi:**
  Start the server with `npm run start:https` or `./golang/beamdrop --https` (or configure `SSL_KEY` & `SSL_CERT`) so mobile browsers treat your LAN IP as a Secure Context.
- **Two devices on separate mobile/corporate networks take long to connect or fail:**
  Strict symmetric NATs/firewalls block direct UDP hole punching. Add free `METERED_DOMAIN` + `METERED_API_KEY` credentials (or your own `TURN_URL`) in `.env` so WebRTC can fall back to an encrypted TURN relay.

---

<div align="center">
  <sub>Built with Node.js, Go, WebSockets, WebRTC, and WebCrypto — ISC License</sub>
</div>
