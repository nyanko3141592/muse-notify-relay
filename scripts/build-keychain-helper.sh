#!/usr/bin/env bash
# Builds and code-signs build/MuseRelayKeychainHelper.app.
# Skips rebuilding if already validly signed and newer than source (unless --force)
# so ad-hoc signed environments never churn their Keychain ACL unnecessarily.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC_PATH="${PROJECT_DIR}/swift/MuseRelayKeychainHelper.swift"
APP_DIR="${PROJECT_DIR}/build/MuseRelayKeychainHelper.app"
BIN_DIR="${APP_DIR}/Contents/MacOS"
BIN_PATH="${BIN_DIR}/MuseRelayKeychainHelper"
PLIST_PATH="${APP_DIR}/Contents/Info.plist"

FORCE=0
if [[ "${1:-}" == "--force" ]]; then
  FORCE=1
fi

if [[ "$FORCE" -eq 0 && -x "$BIN_PATH" && "$BIN_PATH" -nt "$SRC_PATH" ]]; then
  if codesign --verify --deep --strict "$APP_DIR" >/dev/null 2>&1; then
    echo "Up-to-date and validly signed (keeping existing Keychain ACL): ${APP_DIR}"
    exit 0
  fi
fi

mkdir -p "$BIN_DIR"

swiftc -O \
  -framework Foundation \
  -framework Security \
  -framework CryptoKit \
  "$SRC_PATH" \
  -o "$BIN_PATH"

chmod 755 "$BIN_PATH"

cat > "$PLIST_PATH" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>MuseRelayKeychainHelper</string>
  <key>CFBundleIdentifier</key>
  <string>local.muse-notify-relay.keychain</string>
  <key>CFBundleName</key>
  <string>MuseRelayKeychainHelper</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF

SIGN_ID="${MUSE_RELAY_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_ID" ]]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development:/{print $2; exit}' || true)"
fi

if [[ -n "$SIGN_ID" ]]; then
  codesign --force --deep --options runtime --sign "$SIGN_ID" "$APP_DIR"
  echo "Built and signed (${SIGN_ID}): ${APP_DIR}"
else
  codesign --force --deep --sign - "$APP_DIR"
  echo "Built and ad-hoc signed (no Apple Development identity found): ${APP_DIR}"
fi
