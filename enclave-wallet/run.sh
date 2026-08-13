#!/usr/bin/env bash
# RIFT Enclave Wallet — single launcher
# Builds agent if needed, syncs TUI deps, starts everything.
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
AGENT_DIR="$DIR/agent"
TUI_DIR="$DIR/tui"
VENV="$TUI_DIR/.venv"
PORT="${RIFT_AGENT_PORT:-9100}"
STAMP="$VENV/.dep-stamp"

# ── 1. Build agent (rebuild if src changed) ──
if [ ! -f "$AGENT_DIR/dist/index.js" ] || \
   [ "$AGENT_DIR/src" -nt "$AGENT_DIR/dist/index.js" ]; then
    echo "Building agent..."
    cd "$AGENT_DIR"
    npm install --silent 2>/dev/null
    npm run build --silent
    echo "Agent built."
fi

# ── 2. Create venv if missing ──
if [ ! -f "$VENV/bin/python" ]; then
    echo "Creating Python venv..."
    python3 -m venv "$VENV"
fi

# ── 3. Sync TUI deps (re-run if pyproject.toml changed) ──
if [ ! -f "$STAMP" ] || \
   [ "$TUI_DIR/pyproject.toml" -nt "$STAMP" ]; then
    echo "Syncing TUI dependencies..."
    "$VENV/bin/pip" install -q -e "$TUI_DIR"
    touch "$STAMP"
    echo "Done."
fi

# ── 4. Clean stale bytecache (WSL+NTFS timestamps unreliable) ──
find "$TUI_DIR/src" -name "__pycache__" -type d -exec rm -rf {} + 2>/dev/null

# ── 5. Launch ──
export RIFT_AGENT_PORT="$PORT"
export PYTHONDONTWRITEBYTECODE=1
exec "$VENV/bin/rift-tui"
