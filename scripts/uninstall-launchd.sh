#!/usr/bin/env bash
# Stops and removes the LaunchAgent while preserving your Keychain token and ~/.muse-relay state.
set -euo pipefail

LABEL="${MUSE_RELAY_LAUNCHD_LABEL:-local.muse-notify-relay}"
RECONCILE_LABEL="${MUSE_RELAY_RECONCILE_LABEL:-local.muse-notify-relay.reconcile}"
UID_NUM="$(id -u)"

for lbl in "$LABEL" "$RECONCILE_LABEL"; do
  plist="$HOME/Library/LaunchAgents/${lbl}.plist"
  if launchctl print "gui/${UID_NUM}/${lbl}" >/dev/null 2>&1; then
    launchctl bootout "gui/${UID_NUM}/${lbl}" 2>/dev/null || true
  fi
  if [[ -f "$plist" ]]; then
    rm -f "$plist"
  fi
done

echo "Uninstalled LaunchAgents: ${LABEL}, ${RECONCILE_LABEL} (Keychain token and ~/.muse-relay state preserved)"
