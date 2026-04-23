#!/usr/bin/env bash
set -euo pipefail

EXT_SRC="/Users/karan/workspace/Pi/.pi/extensions/chrome.ts"
EXT_DIR="${HOME}/.pi/agent/extensions"

mkdir -p "${EXT_DIR}"
ln -sf "${EXT_SRC}" "${EXT_DIR}/workspace-pi-chrome.ts"

echo "Installed extension symlink:"
echo "  ${EXT_DIR}/workspace-pi-chrome.ts -> ${EXT_SRC}"
echo ""
echo "Restart pi or run /reload inside pi."

