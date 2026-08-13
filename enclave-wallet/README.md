# Enclave Wallet

Cloud-hosted enclave wallet for RIFT merchants. Three components:

| Component | Language | Status |
|-----------|----------|--------|
| **Agent** | TypeScript/Node.js | Active — headless signing daemon |
| **TUI** | Python/Textual | Active — terminal dashboard |
| **Enclave** | Rust | Active — Nitro Enclave signing core |

## Agent — Headless Transaction Signing Daemon

Extracted from `wallet-agent/` (Electron desktop app) into a standalone Node.js process. Same business logic, no Electron dependency.

Supports two signing modes:
- **Local mode** (default): seed phrase in AES-256-GCM encrypted vault, signs transactions locally
- **Enclave mode** (`RIFT_ENCLAVE_MODE=1`): seed lives in AWS Nitro Enclave, agent delegates signing via vsock

### Quick Start

```bash
cd agent
npm install
npm run build
node dist/index.js
```

### Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `RIFT_AGENT_CONFIG_DIR` | `~/.rift-agent` | Config directory |
| `RIFT_AGENT_PORT` | `3100` | Local TCP port the browser UI connects to |
| `RIFT_ENCLAVE_MODE` | — | **Required.** Must be `1` — the agent's startup guard refuses to run without it. |
| `RIFT_ENCLAVE_PCR0` | — | Expected enclave image PCR0 hash (from EIF build). Required for attestation to succeed. |
| `RIFT_ENCLAVE_PCR1`, `RIFT_ENCLAVE_PCR2` | — | Optional additional PCR expectations. |
| `RIFT_KMS_UPDATE_ROLE_ARN` | — | IAM role the agent assumes (via MFA) to call KMS PutKeyPolicy on PCR0 changes. |
| `RIFT_MFA_SERIAL`, `RIFT_MFA_ACCESS_KEY_ID`, `RIFT_MFA_SECRET_ACCESS_KEY` | — | Credentials for the MFA-gated update role. |

**Removed in the Pillar 4 wipe (do not reintroduce):**
`RIFT_AGENT_PASSWORD` (no vault to unlock), `RIFT_AGENT_SOCKET` (no Unix-socket
path), `RIFT_ENCLAVE_DEV` (no dev mode), `RIFT_SEED_BLOB` (seed blob lives in
`~/.rift-agent/config.json`, not an env var). Any of these set in production
are ignored — the agent will not fall back to local/dev signing.

### Docker

```bash
cd agent
docker build -t rift-agent .
docker run -v rift-data:/data -p 9100:9100 rift-agent
```

### Production deployment

The production deployment model is CloudFormation-driven — `cloudformation.yml`
provisions a Nitro-capable EC2 instance, and UserData calls `install.sh` which
writes the real `enclave-wallet.service` systemd unit (with `RIFT_ENCLAVE_MODE=1`,
enclave.env loaded, etc.).

The legacy standalone `agent/systemd/rift-agent.service` file has been removed —
it predates enclave mode, set none of the environment variables the new startup
guard requires, and would hard-crash the agent at boot. See `cloudformation.yml`
for the canonical deployment.

### HTTP API

All endpoints require `Authorization: Bearer <token>` (token at `~/.rift-agent/.api-token`).

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/status` | Setup + lock + running + enclave state |
| POST | `/generate-seed` | Generate BIP39 mnemonic |
| POST | `/setup-seed` | Encrypt + store seed |
| POST | `/unlock` | Decrypt vault |
| POST | `/lock` | Lock vault |
| POST | `/start` | Register xpub + start poller (local or enclave) |
| POST | `/stop` | Stop poller |
| GET | `/api-config` | RIFT server connection |
| POST | `/api-config` | Update connection |
| GET/POST | `/exchange-config` | Provider credentials |
| POST | `/test-exchange/:id` | Health check |
| GET/POST | `/transfer-policy` | Safety caps + allowlist |
| GET | `/gas-wallet` | Gas wallet balances |
| GET | `/wallet-addresses` | Derived addresses |

## Architecture

### Local Mode
```
┌─────────────┐     ┌───────────────┐     ┌──────────────┐
│   TUI        │────>│  Agent HTTP   │────>│  RIFT Server │
│  (Textual)   │     │  (Fastify)    │     │  /api/agent/ │
└─────────────┘     │              │     └──────────────┘
                     │  Wallet      │
                     │  - keystore  │────> Ethereum / Polygon / TRON
                     │  - signer    │
                     │  - executor  │
                     └───────────────┘
```

### Enclave Mode
```
┌─────────────┐     ┌───────────────┐     ┌──────────────┐
│   TUI        │────>│  Agent HTTP   │────>│  RIFT Server │
│  (Textual)   │     │  (Fastify)    │     │  /api/agent/ │
└─────────────┘     │              │     └──────────────┘
                     │  Agent       │
                     │  - executor  │────> Ethereum / Polygon / TRON
                     │  - broadcast │       (raw signed tx)
                     └───────┬───────┘
                             │ vsock
                     ┌───────┴───────┐
                     │ Nitro Enclave │
                     │  - BIP32 HD   │
                     │  - secp256k1  │
                     │  - policy     │
                     │  - TOTP       │
                     └───────────────┘
```

The agent never holds private keys in enclave mode. It builds signing proposals (with chain state from RPC), sends them to the enclave via vsock, receives signed raw transactions, and broadcasts them.
