# BeamDrop — Go Single-Binary Edition

A self-contained Go port of the BeamDrop signaling, TURN/STUN config, SVG QR generator, auto-TLS, and embedded web/PWA server. All frontend assets (`public/` and `jsQR.js`) are compiled directly into one executable via Go `embed`.

## Build Single Binary

```bash
cd golang
go build -ldflags="-s -w" -o beamdrop .
```

Or cross-compile for another platform:

```bash
# Windows 64-bit
GOOS=windows GOARCH=amd64 go build -ldflags="-s -w" -o beamdrop.exe .

# Linux ARM64 (Raspberry Pi / Oracle ARM VPS)
GOOS=linux GOARCH=arm64 go build -ldflags="-s -w" -o beamdrop-arm64 .

# macOS Apple Silicon
GOOS=darwin GOARCH=arm64 go build -ldflags="-s -w" -o beamdrop-mac .
```

## Run

You can copy and run the `beamdrop` binary anywhere—no `node_modules/` or `public/` folder is needed at runtime:

```bash
./beamdrop
```

Enable local self-signed HTTPS (uses pure Go `crypto/ecdsa`, no `openssl` binary required):

```bash
./beamdrop --https
```

CLI flags:

| Flag | Description | Default |
|---|---|---|
| `--port` | HTTP/HTTPS port (overrides `PORT`) | `3000` |
| `--host` | Bind address (overrides `HOST`) | `0.0.0.0` |
| `--https` | Generate/reuse `.certs/` self-signed TLS certs | `false` (`HTTPS=true` env) |
| `--version` | Print binary version and exit | — |

On startup, it reads `.env` (in the working directory or parent directory `../.env`) for `PORT`, `HOST`, `HTTPS`, `SSL_KEY`, `SSL_CERT`, `TRUST_PROXY`, `METERED_DOMAIN`, `METERED_API_KEY`, `TURN_URL`, `TURN_USER`, and `TURN_PASS`.

## Sync Frontend Assets

If you modify files in `../public/`, re-sync them before rebuilding the Go binary:

```bash
./sync-assets.sh
go build -ldflags="-s -w" -o beamdrop .
```

## Run Go Tests

```bash
go test -v ./...
```
