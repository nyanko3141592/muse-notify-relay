#!/usr/bin/env bash
# Installs and starts the periodic reconciliation macOS LaunchAgent (`local.muse-notify-relay.reconcile`).
# Runs in the same GUI session (`gui/<uid>`) as `local.muse-notify-relay`.
# Default interval: 600s (10 minutes) — balances <=10 min recovery latency against low idle overhead.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="${MUSE_RELAY_RECONCILE_LABEL:-local.muse-notify-relay.reconcile}"
INTERVAL="${MUSE_RELAY_RECONCILE_INTERVAL:-600}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
RUNNER="${PROJECT_DIR}/scripts/run-reconcile.sh"
NODE_BIN="$(command -v node || true)"

if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]] || [[ "$INTERVAL" -lt 60 ]]; then
  echo "Error: MUSE_RELAY_RECONCILE_INTERVAL must be an integer >= 60 (got '${INTERVAL}')" >&2
  exit 2
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node not found in PATH" >&2
  exit 1
fi

PATH_ENV="${HOME}/.local/bin:$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

eval "$(cd "$PROJECT_DIR" && "$NODE_BIN" --input-type=module -e '
  import { loadConfig } from "./src/config.mjs";
  const cfg = loadConfig();
  console.log("SOCKET_PATH=" + JSON.stringify(cfg.resolved.socketPath));
  console.log("LEDGER_PATH=" + JSON.stringify(cfg.resolved.ledgerPath));
  console.log("LOGS_DIR=" + JSON.stringify(cfg.resolved.logsDir));
')"

mkdir -p "$HOME/Library/LaunchAgents" "$(dirname "$SOCKET_PATH")" "$LOGS_DIR"
chmod 700 "$(dirname "$SOCKET_PATH")" "$LOGS_DIR"
chmod +x "$RUNNER" "${PROJECT_DIR}/bin/t3-lane-relay" "${PROJECT_DIR}/src/notify_relay.py"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${RUNNER}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${PATH_ENV}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>MUSE_RELAY_LAUNCHD_LABEL</key>
    <string>${MUSE_RELAY_LAUNCHD_LABEL:-local.muse-notify-relay}</string>
    <key>MUSE_RELAY_SOCKET</key>
    <string>${SOCKET_PATH}</string>
    <key>MUSE_RELAY_LEDGER</key>
    <string>${LEDGER_PATH}</string>
    <key>MUSE_RELAY_LOGS_DIR</key>
    <string>${LOGS_DIR}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${INTERVAL}</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${LOGS_DIR}/reconcile.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/reconcile.err.log</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST_PATH"

UID_NUM="$(id -u)"
if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || break
    sleep 0.2
  done
fi
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo "Installed and started periodic reconcile LaunchAgent: ${LABEL}"
echo "Plist: ${PLIST_PATH}"
echo "Interval: ${INTERVAL}s"
echo "Log: ${LOGS_DIR}/reconcile.log"
