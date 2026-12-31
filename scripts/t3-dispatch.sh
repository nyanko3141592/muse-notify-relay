#!/usr/bin/env bash
# Standard orchestrator dispatch wrapper for muse-notify-relay.
# Performs all three steps atomically so no T3 run goes unregistered:
#   1. Starts (or sends a follow-up to) a T3 thread via public `t3 thread start|send --json`
#   2. Immediately registers `run_id`, `--origin`, `--origin-session-id`, `--progress`, and `--artifact` in relay-ledger.json
#   3. Launches the detached per-run terminal watcher (backed up by periodic `reconcile` LaunchAgent)
set -euo pipefail

SCRIPT_PATH="$(realpath "$0")"
PROJECT_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
DISPATCH_BIN="${PROJECT_DIR}/bin/t3-dispatch-watch"

usage() {
  cat <<'EOF'
t3-dispatch.sh — Standard dispatch wrapper (t3 thread start|send -> register-dispatch -> watcher)

Usage:
  scripts/t3-dispatch.sh [start] \
    --project <workspace-dir> \
    (--prompt <text> | --prompt-file <path>) \
    [--origin <channel-ref>] \
    (--origin-session-id <side-chat-uuid> | --origin-from-run-id <requester-run-id>) \
    [--progress <path/to/PROGRESS.md>] \
    [--artifact <path/to/output> ...] \
    [--task-id <id>] \
    [--provider <providerInstanceId>] \
    [--model <model>] \
    [--advice-json <local-metadata-json>] \
    [--option <id=value> ...] \
    [--title <title>] \
    [--worktree <ref>] [--branch <name>] \
    [--revision <rev>] \
    [--max-sec <sec>] [--no-watch]

  scripts/t3-dispatch.sh send \
    --thread-id <t3-thread-id> \
    --work-dir <workspace-dir> \
    (--prompt <text> | --prompt-file <path>) \
    [--origin <channel-ref>] \
    (--origin-session-id <side-chat-uuid> | --origin-from-run-id <requester-run-id>) \
    [--progress <path/to/PROGRESS.md>] \
    [--artifact <path/to/output> ...] \
    [--task-id <id>] \
    [--provider <providerInstanceId>] \
    [--model <model>] \
    [--advice-json <local-metadata-json>] \
    [--revision <rev>] \
    [--max-sec <sec>] [--no-watch]

Notes:
  - Always use this wrapper (or `~/.local/bin/t3-dispatch`) instead of raw `t3 thread start|send`
    so `run_id` is registered in `~/.muse-relay/relay-ledger.json` immediately.
  - `--origin` records the requester chat reference (default: "main") for `t3-lane-relay show`.
  - Provide the requester UUID or inherit it from the exact requester run.
    Missing, invalid and fixed fallback UUIDs stop dispatch before calling T3.
  - `--progress` defaults to `<workspace-dir>/PROGRESS.md`; `--artifact` is repeatable.
  - `--task-id` is auto-generated if omitted.
EOF
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 2
fi

case "$1" in
  -h|--help|help)
    usage
    exit 0
    ;;
  start|send|watch)
    exec "$DISPATCH_BIN" "$@"
    ;;
  *)
    # Allow shorthand without explicit subcommand: detect `send` if `--thread-id` is passed.
    SUBCMD="start"
    for arg in "$@"; do
      if [[ "$arg" == "--thread-id" || "$arg" == --thread-id=* ]]; then
        SUBCMD="send"
        break
      fi
    done
    exec "$DISPATCH_BIN" "$SUBCMD" "$@"
    ;;
esac
