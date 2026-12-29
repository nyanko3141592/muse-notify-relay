#!/usr/bin/env bash
# Periodic reconciliation runner invoked by the macOS LaunchAgent (`local.muse-notify-relay.reconcile`).
# Runs `t3-lane-relay reconcile --ensure-service` once and emits a single timestamped JSON log line.
# Contains NO credentials, tokens, or Keychain access.
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

TS="$(date '+%Y-%m-%dT%H:%M:%S%z')"
OUT="$("${PROJECT_DIR}/bin/t3-lane-relay" reconcile --ensure-service 2>&1)"
RC=$?
# Flatten any unexpected newlines so each run stays a single log record.
ONELINE="$(printf '%s' "$OUT" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
printf '[%s] exit=%d %s\n' "$TS" "$RC" "$ONELINE"
exit "$RC"
