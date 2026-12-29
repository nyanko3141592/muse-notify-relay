#!/usr/bin/env bash
# Installs and starts the macOS LaunchAgent (`local.muse-notify-relay`).
# Never overwrites or deletes existing Keychain tokens, ~/.muse-relay/config.json, or pairing.json.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="${MUSE_RELAY_LAUNCHD_LABEL:-local.muse-notify-relay}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
VENV_PY="${PROJECT_DIR}/.venv/bin/python"
KC_HELPER="${PROJECT_DIR}/build/MuseRelayKeychainHelper.app/Contents/MacOS/MuseRelayKeychainHelper"
NODE_BIN="$(command -v node)"
PATH_ENV="${HOME}/.local/bin:$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

if [[ ! -x "$VENV_PY" ]]; then
  echo "Error: Python venv not found at ${VENV_PY}. Run: npm run setup:venv" >&2
  exit 1
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node not found in PATH" >&2
  exit 1
fi
if [[ ! -x "$KC_HELPER" ]]; then
  echo "Building signed MuseRelayKeychainHelper.app..."
  bash "${PROJECT_DIR}/scripts/build-keychain-helper.sh"
fi

eval "$(cd "$PROJECT_DIR" && "$NODE_BIN" --input-type=module -e '
  import { generateSessionId, isValidSessionId, loadConfig, saveUserSessionId } from "./src/config.mjs";
  const cfg = loadConfig();
  const nr = cfg.notifyRelay || {};
  let sessionId = String(nr.sessionId || "").trim();
  if (!sessionId && process.env.MUSE_RELAY_SESSION_ID === undefined && process.env.MUSE_RELAY_IGNORE_LOCAL_CONFIG !== "1") {
    sessionId = generateSessionId();
    const savedPath = saveUserSessionId(cfg.resolved.userConfigPath, sessionId);
    console.error(`Generated dedicated side-chat UUID "${sessionId}" and saved to ${savedPath}`);
  } else if (sessionId && !isValidSessionId(sessionId)) {
    console.error(
      `Warning: notifyRelay.sessionId ("${sessionId}") is not a valid UUID; Muse VM requires a UUID-formatted session_id. Run: muse-relay setup --notify-session <uuid> (or muse-relay setup to auto-generate one).`
    );
  }
  console.log("STATE_DIR=" + JSON.stringify(cfg.resolved.stateDir));
  console.log("SOCKET_PATH=" + JSON.stringify(cfg.resolved.socketPath));
  console.log("LEDGER_PATH=" + JSON.stringify(cfg.resolved.ledgerPath));
  console.log("LOGS_DIR=" + JSON.stringify(cfg.resolved.logsDir));
  console.log("DISPLAY_NAME=" + JSON.stringify(cfg.displayName || "MuseRelay-Mac"));
  console.log("KEYCHAIN_SERVICE=" + JSON.stringify(cfg.resolved.keychainService));
  console.log("SDK_TOKEN_ENV_FILE=" + JSON.stringify(cfg.resolved.sdkTokenEnvFile || ""));
  console.log("NOTIFY_SESSION_ID=" + JSON.stringify(sessionId));
')"

mkdir -p "$HOME/Library/LaunchAgents" "$STATE_DIR" "$(dirname "$SOCKET_PATH")" "$LOGS_DIR"
chmod 700 "$STATE_DIR" "$(dirname "$SOCKET_PATH")" "$LOGS_DIR"
chmod +x "${PROJECT_DIR}/src/service.py" "${PROJECT_DIR}/src/pair.py" "${PROJECT_DIR}/src/notify_relay.py" "${PROJECT_DIR}/src/t3_dispatch_watch.py"

ENV_FILE_XML=""
if [[ -n "$SDK_TOKEN_ENV_FILE" ]]; then
  ENV_FILE_XML="    <key>MUSE_RELAY_ENV_FILE</key>
    <string>${SDK_TOKEN_ENV_FILE}</string>"
fi

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${KC_HELPER}</string>
    <string>exec-service</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${PATH_ENV}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>MUSEGADGET_STATE_DIR</key>
    <string>${STATE_DIR}</string>
    <key>MUSE_RELAY_STATE_DIR</key>
    <string>${STATE_DIR}</string>
    <key>MUSE_RELAY_SOCKET</key>
    <string>${SOCKET_PATH}</string>
    <key>MUSE_RELAY_LEDGER</key>
    <string>${LEDGER_PATH}</string>
    <key>MUSE_RELAY_LOGS_DIR</key>
    <string>${LOGS_DIR}</string>
    <key>MUSE_RELAY_DISPLAY_NAME</key>
    <string>${DISPLAY_NAME}</string>
    <key>MUSE_RELAY_KEYCHAIN_SERVICE</key>
    <string>${KEYCHAIN_SERVICE}</string>
    <key>MUSE_RELAY_SESSION_ID</key>
    <string>${NOTIFY_SESSION_ID}</string>
${ENV_FILE_XML}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${LOGS_DIR}/service.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/service.err.log</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
  # SIGTERM shutdown can outlast the old two-second reload window.
  for _ in {1..150}; do
    launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || break
    sleep 0.2
  done
  if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
    echo "Timed out waiting for ${LABEL} removal" >&2
    exit 1
  fi
fi
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"

echo "Installed and started LaunchAgent: ${LABEL}"
echo "Plist: ${PLIST_PATH}"
echo "Launcher: ${KC_HELPER} exec-service"
echo "Relay Socket: ${SOCKET_PATH} (fixed session=${NOTIFY_SESSION_ID:-UNSET})"
echo "State Dir: ${STATE_DIR} (persists across reinstalls)"
echo "Keychain Service (default token store): ${KEYCHAIN_SERVICE}"

if [[ "${MUSE_RELAY_SKIP_RECONCILE:-0}" != "1" && -f "${PROJECT_DIR}/scripts/install-reconcile-launchd.sh" ]]; then
  bash "${PROJECT_DIR}/scripts/install-reconcile-launchd.sh"
fi
