#!/usr/bin/env bash
# Stop the Nitro Enclave + vsock proxy after the agent stops.
# Called by systemd as ExecStopPost.

# Kill vsock proxy
if [[ -f /tmp/rift-proxy.pid ]]; then
  kill "$(cat /tmp/rift-proxy.pid)" 2>/dev/null || true
  rm -f /tmp/rift-proxy.pid
fi
pkill -f "tcp2vsock" 2>/dev/null || true

# Terminate enclave
EXISTING_EID=$(nitro-cli describe-enclaves 2>/dev/null | grep -o '"EnclaveID": "[^"]*"' | head -1 | cut -d'"' -f4 || echo "")
if [[ -n "$EXISTING_EID" ]]; then
  nitro-cli terminate-enclave --enclave-id "$EXISTING_EID" 2>/dev/null || true
fi

rm -f /tmp/tcp2vsock.py /tmp/rift-enclave-cid.txt
echo "[enclave] Stopped"
