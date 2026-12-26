#!/usr/bin/env bash
# Stops and removes the LaunchAgent while preserving your Keychain token and ~/.muse-relay state.
set -euo pipefail

LABEL="${MUSE_RELAY_LAUNCHD_LABEL:-local.muse-notify-relay}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
fi
if [[ -f "$PLIST_PATH" ]]; then
  rm -f "$PLIST_PATH"
fi

echo "Uninstalled LaunchAgent: ${LABEL} (Keychain token and ~/.muse-relay state preserved)"
