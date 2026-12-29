#!/usr/bin/env bash
# Standalone 1-command installer for muse-notify-relay.
# Idempotent: never deletes or overwrites existing Keychain tokens, ~/.muse-relay/config.json,
# or ~/.muse-relay/state/pairing.json.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="${MUSE_RELAY_BIN_DIR:-$HOME/.local/bin}"
DO_VENV=1
DO_BUILD=1
DO_LAUNCHD=1
RUN_SETUP=0
FORCE_SKILLS=0
DRY_RUN=0
CUSTOM_SKILL_DIRS=()
SETUP_ARGS=()

usage() {
  cat <<'EOF'
install.sh — Install muse-notify-relay (standalone verified push notification bridge to Muse)

Usage:
  bash scripts/install.sh [options]

Options:
  --bin-dir <dir>         Target directory for CLI symlinks (default: $HOME/.local/bin)
  --skill-dir <dir>       Agent skill directory to link lane-completion-notify into (repeatable)
  --force-skill-links     Replace existing lane-completion-notify links in detected skill dirs
  --setup                 Immediately run interactive `muse-relay setup` after installation
  --notify-session <id>   Passed to `muse-relay setup` when combined with --setup
  --no-venv               Skip setting up .venv
  --no-build              Skip building MuseBLEPair.app and MuseRelayKeychainHelper.app
  --no-launchd            Skip installing/restarting the macOS LaunchAgent
  --dry-run               Print actions without modifying the system
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bin-dir)
      BIN_DIR="$2"
      shift 2
      ;;
    --skill-dir)
      CUSTOM_SKILL_DIRS+=("$2")
      shift 2
      ;;
    --force-skill-links)
      FORCE_SKILLS=1
      shift
      ;;
    --setup)
      RUN_SETUP=1
      shift
      ;;
    --notify-session)
      SETUP_ARGS+=("--notify-session" "$2")
      shift 2
      ;;
    --no-venv)
      DO_VENV=0
      shift
      ;;
    --no-build)
      DO_BUILD=0
      shift
      ;;
    --no-launchd)
      DO_LAUNCHD=0
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

run_step() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

echo "==> Installing muse-notify-relay from ${PROJECT_DIR}"

if [[ "$DRY_RUN" -eq 0 ]]; then
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "Error: muse-notify-relay requires macOS (CoreBluetooth + macOS Keychain + launchd)." >&2
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js 22+ is required. Install via: brew install node" >&2
    exit 1
  fi
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ "$NODE_MAJOR" -lt 22 ]]; then
    echo "Error: Node.js 22+ is required (found $(node -v)). Upgrade via: brew install node" >&2
    exit 1
  fi
  if [[ "$DO_VENV" -eq 1 && ! -x "${PROJECT_DIR}/.venv/bin/python" ]] && ! command -v uv >/dev/null 2>&1; then
    echo "Error: uv is required to create .venv. Install via: brew install uv (or https://docs.astral.sh/uv/)" >&2
    exit 1
  fi
  if [[ "$DO_BUILD" -eq 1 ]] && ! command -v swiftc >/dev/null 2>&1; then
    echo "Error: swiftc (Xcode Command Line Tools) is required. Install via: xcode-select --install" >&2
    exit 1
  fi
fi

if [[ "$DO_VENV" -eq 1 ]]; then
  if [[ -x "${PROJECT_DIR}/.venv/bin/python" ]]; then
    echo "[ok] Python venv already exists: ${PROJECT_DIR}/.venv"
  else
    echo "[step] Setting up musegadget Python venv..."
    run_step bash "${PROJECT_DIR}/scripts/setup-venv.sh"
  fi
fi

if [[ "$DO_BUILD" -eq 1 ]]; then
  echo "[step] Building MuseBLEPair.app and signed MuseRelayKeychainHelper.app..."
  run_step bash "${PROJECT_DIR}/scripts/build-ble.sh"
  run_step bash "${PROJECT_DIR}/scripts/build-keychain-helper.sh"
fi

echo "[step] Linking CLI commands into ${BIN_DIR}..."
run_step mkdir -p "$BIN_DIR"
for cmd in decision-api muse-relay lane-notify t3-lane-relay t3-dispatch-watch; do
  src="${PROJECT_DIR}/bin/${cmd}"
  dst="${BIN_DIR}/${cmd}"
  run_step chmod +x "$src"
  run_step ln -sfn "$src" "$dst"
  echo "  linked: ${dst} -> ${src}"
done
run_step chmod +x "${PROJECT_DIR}/scripts/t3-dispatch.sh"
run_step ln -sfn "${PROJECT_DIR}/scripts/t3-dispatch.sh" "${BIN_DIR}/t3-dispatch"
echo "  linked: ${BIN_DIR}/t3-dispatch -> ${PROJECT_DIR}/scripts/t3-dispatch.sh"

CANONICAL_SKILL="${PROJECT_DIR}/skills/lane-completion-notify"
SKILL_TARGETS=()
if [[ "${#CUSTOM_SKILL_DIRS[@]}" -gt 0 ]]; then
  SKILL_TARGETS=("${CUSTOM_SKILL_DIRS[@]}")
else
  for candidate in \
    "$HOME/.agents/skills" \
    "$HOME/.codex/skills" \
    "$HOME/.claude/skills" \
    "$HOME/.gemini/config/skills" \
    "$HOME/.config/opencode/skills"; do
    parent="$(dirname "$candidate")"
    if [[ -d "$candidate" || -d "$parent" ]]; then
      SKILL_TARGETS+=("$candidate")
    fi
  done
fi

echo "[step] Linking common lane skill (${CANONICAL_SKILL})..."
for sdir in "${SKILL_TARGETS[@]}"; do
  link_path="${sdir}/lane-completion-notify"
  if [[ -e "$link_path" || -L "$link_path" ]]; then
    if [[ "$FORCE_SKILLS" -eq 1 ]]; then
      run_step mkdir -p "$sdir"
      run_step ln -sfn "$CANONICAL_SKILL" "$link_path"
      echo "  updated: ${link_path} -> ${CANONICAL_SKILL}"
    else
      echo "  kept existing: ${link_path} (use --force-skill-links to replace)"
    fi
  else
    run_step mkdir -p "$sdir"
    run_step ln -sfn "$CANONICAL_SKILL" "$link_path"
    echo "  linked: ${link_path} -> ${CANONICAL_SKILL}"
  fi
done

if [[ "$DO_LAUNCHD" -eq 1 ]]; then
  echo "[step] Installing / restarting macOS LaunchAgent..."
  run_step bash "${PROJECT_DIR}/scripts/install-launchd.sh"
fi

echo ""
echo "Installation complete."
case ":$PATH:" in
  *":${BIN_DIR}:"*)
    ;;
  *)
    echo ""
    echo "Note: ${BIN_DIR} is not currently in your PATH."
    echo "Add it to ~/.zshrc so \`muse-relay\` and \`lane-notify\` are always available:"
    echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

if [[ "$RUN_SETUP" -eq 1 ]]; then
  echo ""
  echo "[step] Starting interactive setup (token -> LaunchAgent -> BLE pairing -> verification)..."
  if [[ "${#SETUP_ARGS[@]}" -gt 0 ]]; then
    run_step "${PROJECT_DIR}/bin/muse-relay" setup "${SETUP_ARGS[@]}"
  else
    run_step "${PROJECT_DIR}/bin/muse-relay" setup
  fi
else
  echo "Next step (one-time Keychain token + BLE pairing + live verification):"
  echo "  muse-relay setup   (or: ./bin/muse-relay setup)"
fi
