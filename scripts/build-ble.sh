#!/usr/bin/env bash
# Builds build/MuseBLEPair.app (macOS CoreBluetooth GATT peripheral shim for Muse Gadget pairing).
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC_PATH="${PROJECT_DIR}/swift/MuseBLEBridge.swift"
APP_DIR="${PROJECT_DIR}/build/MuseBLEPair.app"
BIN_DIR="${APP_DIR}/Contents/MacOS"
BIN_PATH="${BIN_DIR}/MuseBLEPair"
PLIST_PATH="${APP_DIR}/Contents/Info.plist"

FORCE=0
if [[ "${1:-}" == "--force" ]]; then
  FORCE=1
fi

if [[ "$FORCE" -eq 0 && -x "$BIN_PATH" && "$BIN_PATH" -nt "$SRC_PATH" ]]; then
  if codesign --verify --deep --strict "$APP_DIR" >/dev/null 2>&1; then
    echo "Up-to-date and validly signed (keeping existing Bluetooth TCC grant): ${APP_DIR}"
    exit 0
  fi
fi

mkdir -p "$BIN_DIR"

swiftc -O \
  -framework AppKit \
  -framework CoreBluetooth \
  -framework Foundation \
  "$SRC_PATH" \
  -o "$BIN_PATH"

cat > "$PLIST_PATH" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>MuseBLEPair</string>
  <key>CFBundleIdentifier</key>
  <string>local.muse-notify-relay.ble</string>
  <key>CFBundleName</key>
  <string>MuseBLEPair</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSBluetoothAlwaysUsageDescription</key>
  <string>muse-notify-relay uses Bluetooth LE once to pair this Mac with the Muse app as a Muse Gadget.</string>
  <key>NSBluetoothPeripheralUsageDescription</key>
  <string>muse-notify-relay advertises a Muse Gadget Bluetooth LE service so the Muse app can pair with this Mac.</string>
</dict>
</plist>
EOF

SIGN_ID="${MUSE_RELAY_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_ID" ]]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development:/{print $2; exit}' || true)"
fi

if [[ -n "$SIGN_ID" ]]; then
  codesign --force --deep --sign "$SIGN_ID" "$APP_DIR"
  echo "Built and signed (${SIGN_ID}): ${APP_DIR}"
else
  codesign --force --deep --sign - "$APP_DIR" >/dev/null 2>&1 || true
  echo "Built and ad-hoc signed: ${APP_DIR}"
fi
