#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

rm -rf "$SCRIPT_DIR/internal/assets/public"
mkdir -p "$SCRIPT_DIR/internal/assets/vendor"

cp -r "$ROOT_DIR/public" "$SCRIPT_DIR/internal/assets/public"

if [[ -f "$ROOT_DIR/node_modules/jsqr/dist/jsQR.js" ]]; then
  cp "$ROOT_DIR/node_modules/jsqr/dist/jsQR.js" "$SCRIPT_DIR/internal/assets/vendor/jsQR.js"
fi

echo "Synced assets from $ROOT_DIR/public into $SCRIPT_DIR/internal/assets/"
