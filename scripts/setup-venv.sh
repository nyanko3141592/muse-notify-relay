#!/usr/bin/env bash
# Creates/updates .venv with Meta's official muse-gadget-sdk (Apache-2.0) on macOS.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VENV_DIR="${PROJECT_DIR}/.venv"

if ! command -v uv >/dev/null 2>&1; then
  echo "Error: uv not found in PATH. Install uv: https://docs.astral.sh/uv/" >&2
  exit 1
fi

if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
  uv venv --python 3.12 "${VENV_DIR}" || uv venv "${VENV_DIR}"
fi

uv pip install --link-mode=copy --python "${VENV_DIR}/bin/python" \
  "git+https://github.com/meta/muse-gadget-sdk.git#subdirectory=linux"

echo "muse-notify-relay Python venv ready: ${VENV_DIR}"
