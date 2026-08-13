#!/usr/bin/env bash
# Start the Nitro Enclave + vsock proxy before the agent.
# Called by systemd as ExecStartPre.
set -euo pipefail

INSTALL_DIR="$HOME/enclave-wallet"
EIF_PATH="$INSTALL_DIR/enclave/rift-enclave.eif"

# Stop any existing enclave
EXISTING_EID=$(nitro-cli describe-enclaves 2>/dev/null | grep -o '"EnclaveID": "[^"]*"' | head -1 | cut -d'"' -f4 || echo "")
if [[ -n "$EXISTING_EID" ]]; then
  nitro-cli terminate-enclave --enclave-id "$EXISTING_EID" 2>/dev/null || true
  sleep 1
fi

# Start enclave
if [[ ! -f "$EIF_PATH" ]]; then
  echo "[enclave] EIF not found at $EIF_PATH"
  exit 1
fi

ENCLAVE_OUTPUT=$(nitro-cli run-enclave --eif-path "$EIF_PATH" --cpu-count 2 --memory 512 2>&1)
echo "$ENCLAVE_OUTPUT"

ENCLAVE_CID=$(echo "$ENCLAVE_OUTPUT" | grep -o '"EnclaveCID": [0-9]*' | head -1 | grep -o '[0-9]*$')
if [[ -z "$ENCLAVE_CID" ]]; then
  echo "[enclave] Failed to start enclave"
  exit 1
fi

echo "[enclave] Running (CID: $ENCLAVE_CID)"

# Kill any existing vsock proxy
pkill -f "tcp2vsock" 2>/dev/null || true
sleep 0.5

# Start TCP-to-vsock proxy
cat > /tmp/tcp2vsock.py << 'PROXYEOF'
import socket, sys, threading, time

VSOCK_PORT = 5005
TCP_PORT = 5005
AF_VSOCK = 40
conn_id = 0

def proxy(src, dst, label):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                print(f"[proxy] {label} EOF", flush=True)
                break
            dst.sendall(data)
    except socket.timeout:
        print(f"[proxy] {label} timeout (30s)", flush=True)
    except Exception as e:
        print(f"[proxy] {label} error: {e}", flush=True)
    finally:
        try: src.close()
        except: pass
        try: dst.close()
        except: pass
        print(f"[proxy] {label} closed", flush=True)

def main():
    global conn_id
    cid = int(sys.argv[1])
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', TCP_PORT))
    srv.listen(8)
    print(f"[proxy] TCP 127.0.0.1:{TCP_PORT} -> vsock {cid}:{VSOCK_PORT}", flush=True)
    while True:
        tcp_conn, addr = srv.accept()
        conn_id += 1
        cid_label = f"conn#{conn_id}"
        print(f"[proxy] {cid_label} accepted from {addr}", flush=True)
        # Set timeouts to detect dead connections (prevents proxy threads hanging forever)
        tcp_conn.settimeout(30)  # 30s — matches enclave's socket timeout
        # Connect to enclave via vsock
        vsock_conn = socket.socket(AF_VSOCK, socket.SOCK_STREAM)
        try:
            vsock_conn.connect((cid, VSOCK_PORT))
            vsock_conn.settimeout(30)  # 30s — matches enclave's socket timeout
        except Exception as e:
            print(f"[proxy] {cid_label} vsock connect failed: {e}", flush=True)
            tcp_conn.close()
            continue
        print(f"[proxy] {cid_label} vsock connected", flush=True)
        threading.Thread(target=proxy, args=(tcp_conn, vsock_conn, f"{cid_label} tcp->vsock"), daemon=True).start()
        threading.Thread(target=proxy, args=(vsock_conn, tcp_conn, f"{cid_label} vsock->tcp"), daemon=True).start()

if __name__ == '__main__':
    main()
PROXYEOF

python3.11 /tmp/tcp2vsock.py "$ENCLAVE_CID" &
PROXY_PID=$!
sleep 1

if ! kill -0 "$PROXY_PID" 2>/dev/null; then
  echo "[enclave] Vsock proxy failed to start"
  exit 1
fi

echo "[enclave] Vsock proxy running (PID: $PROXY_PID)"
echo "$PROXY_PID" > /tmp/rift-proxy.pid
echo "$ENCLAVE_CID" > /tmp/rift-enclave-cid.txt
