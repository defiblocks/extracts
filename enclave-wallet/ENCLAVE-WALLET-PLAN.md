# Enclave Wallet Architecture Plan

## Executive Summary

Replace the current desktop Electron wallet agent with a **cloud-hosted signing enclave** that holds the merchant's seed phrase inside hardware-isolated memory (AWS Nitro Enclave). The seed can never be extracted — even by an attacker with full root access to the VM, or by AWS itself. All allowlist and spending policy changes require **dual authorization**: RIFT server signature + merchant's Google Authenticator TOTP code.

**Core design principle:** RIFT is **informational, never authoritative**. RIFT provides routing proposals (detected deposits, suggested forwards/refunds); the enclave independently validates every proposal against its own merchant-approved policy before signing. RIFT cannot authorize transfers — only the enclave's internal policy can. Communication is read-only in steady state: (1) agent → blockchain (signed transactions, gated by enclave policy), (2) xpub registration (write-once at setup, attestation-protected), (3) config update relay (RIFT → agent → enclave, but enclave independently validates with TOTP + signature). The enclave enforces policy in hardware — no remote lock mechanism is needed because the enclave **is** the lock.

**Security property:** Zero single points of failure. Compromising any one system gives the attacker nothing actionable. Even compromising any two of three systems (VM + RIFT + phone) keeps funds safe (with co-signing ON). The read-only communication design ensures a cracked node cannot modify or poison any other node.

**Monthly cost:** ~$35/month per merchant.

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  Merchant's Phone                                                │
│  ┌───────────────────────┐                                       │
│  │  Google Authenticator  │  ← TOTP shared secret                │
│  │  6-digit code / 30s   │  ← Required for config changes        │
│  └───────────────────────┘                                       │
└──────────────────────┬──────────────────────────────────────────┘
                       │ merchant types code into RIFT dashboard
                       ▼
┌──────────────────────────────────────────────────────────────────┐
│  RIFT Server (Railway)                                            │
│                                                                   │
│  Dashboard UI:        merchant manages invoices, settings          │
│  Config signing key:  signs allowlist/cap changes                  │
│  Chain scanner:       watches deposit addresses for outgoing txs   │
│  Anomaly detection:   alerts on unauthorized transfers             │
│  Read-only agent API: serves tasks, no writes from agent          │
│                                                                   │
│  Does NOT have: seed, TOTP secret, AWS credentials                │
└──────────────────────┬──────────────────────────────────────────┘
                       │ HTTPS (tasks + signed config updates)
                       ▼
┌──────────────────────────────────────────────────────────────────┐
│  AWS EC2 Instance (~$30-50/month)                                 │
│                                                                   │
│  Agent Process (Node.js, headless — no Electron):                 │
│  ├── Polls RIFT for routing proposals (read-only, advisory)        │
│  ├── Receives signed config updates, relays to enclave            │
│  ├── Receives signed transactions from enclave                    │
│  ├── Broadcasts to blockchain RPC (TronGrid, Alchemy)             │
│  └── Has NO seed, NO signing keys, NO config authority            │
│                                                                   │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │  AWS NITRO ENCLAVE (hardware-sealed, isolated)              │   │
│  │                                                              │   │
│  │  Holds:                                                      │   │
│  │  ├── Merchant's HD seed (plaintext, in CPU-encrypted RAM)    │   │
│  │  ├── TOTP shared secret (verifies merchant's phone code)     │   │
│  │  ├── RIFT config public key (verifies RIFT signatures)       │   │
│  │  ├── Address allowlist (exchange deposit addresses)           │   │
│  │  ├── Daily spending caps per asset                            │   │
│  │  └── Daily spending ledger (resets every 24h)                │   │
│  │                                                              │   │
│  │  Does:                                                       │   │
│  │  ├── BIP32 HD key derivation (m/44'/60'/0'/... etc.)         │   │
│  │  ├── Transaction signing (only to allowed addresses)         │   │
│  │  ├── Allowlist/cap changes (only with RIFT sig + TOTP)       │   │
│  │  └── KMS attestation on boot (to decrypt seed from backup)   │   │
│  │                                                              │   │
│  │  Cannot:                                                     │   │
│  │  ├── Be read by the VM OS, even with root                    │   │
│  │  ├── Be accessed by AWS employees                            │   │
│  │  ├── Be debugged or attached to                              │   │
│  │  └── Sign to addresses not in allowlist                      │   │
│  └────────────────────────────────────────────────────────────┘   │
│                                                                   │
└──────────────────────────────────────────────────────────────────┘
                       │ signed transactions
                       ▼
              Blockchain RPCs
        (Alchemy, TronGrid — public)
                       │
                       ▼
        Ethereum / Polygon / TRON
```

---

## Component Details

### 1. Nitro Enclave (Signing Core)

**What it is:** An isolated virtual machine inside the EC2 instance with no external network, no persistent storage, no SSH access. Communicates only with the parent VM via a local vsock channel.

**What runs inside:**
- BIP32 HD derivation (EVM: `m/44'/60'/0'`, TRON: `m/44'/195'/0'`)
- secp256k1 transaction signing
- Allowlist enforcement (destination address validation)
- Per-asset daily spending cap enforcement
- TOTP verification (Google Authenticator code validation) with rate limiting
- RIFT config signature verification

**Memory protection:** The Nitro hypervisor encrypts enclave memory with a key embedded in the CPU. The parent VM's OS kernel cannot read enclave memory via any mechanism — no syscall, no `/proc`, no debugger, no DMA. This is enforced by hardware, not software.

**Attestation:** On boot, the Nitro hypervisor generates a cryptographic attestation document containing:
- PCR0: Hash of the enclave image (your exact code)
- PCR1: Hash of the Linux kernel inside the enclave
- PCR2: Hash of the application
- Signed by the Nitro Attestation PKI (AWS hardware root of trust)

This attestation is presented to KMS to prove the enclave is running legitimate, unmodified code before KMS releases the seed decryption key.

**Remote attestation (anti-VM-MITM):** On boot, the enclave generates an ephemeral Ed25519 signing keypair. The public key is embedded in a Nitro attestation document and sent to RIFT. RIFT validates the attestation (checks PCR values against known-good EIF hash, verifies AWS Nitro PKI signature), then extracts and stores the enclave's session public key. All subsequent enclave responses (address derivations, signed transactions) are signed with this ephemeral key. A compromised VM cannot forge responses because it does not have the ephemeral private key (which lives only in CPU-encrypted enclave memory). This key rotates on every enclave reboot.

### 2. Agent Process (Task Runner)

**What it is:** Headless Node.js process running on the EC2 instance (outside the enclave). Replaces the current Electron app.

**Responsibilities:**
- Poll RIFT server for routing proposals (`GET /api/agent/proposals`)
- Relay proposals to enclave via vsock (enclave decides whether to sign)
- Receive signed transactions from enclave (or rejection if policy disallows)
- Broadcast signed transactions to blockchain RPCs
- Relay signed config updates from RIFT to enclave
- Health checks and logging

**What it does NOT have:**
- No seed phrase or private keys
- No config signing authority
- No TOTP secret
- No ability to read enclave memory
- No write access to RIFT API

**If compromised:** Attacker can see pending proposals and broadcast transactions, but enclave validates every proposal against its internal policy — can only sign to addresses in the merchant's allowlist, within spending caps. Cannot change the allowlist, cannot extract the seed, cannot modify spending caps.

### 3. RIFT Server (Informational — Not Authoritative)

**Key distinction:** RIFT provides **routing proposals**, not commands. A proposal says "deposit X was detected at address Y, suggested forward to Z." The enclave decides whether to sign based on its own internal policy. RIFT cannot authorize, command, or force any transfer.

**Changes from current architecture:**

| Current | New |
|---------|-----|
| Agent API serves "tasks" that agent executes as commands | Agent API serves **proposals** that enclave independently validates |
| Server trusts agent's self-reported task completion | Server **watches the chain** independently to detect forwards/refunds |
| Agent registers xpub via API | Enclave sends xpub at setup (write-once, attestation-protected) |
| Agent publishes exchange quotes | Server fetches public rates directly (WhiteBIT/Coinmania public APIs) |
| No allowlist management | Server **co-signs config updates** (only when co-signing is enabled) |
| No outgoing tx monitoring | Server **scans for outgoing txs** from deposit addresses and matches to proposals |

**RIFT server responsibilities (all informational/UI):**
- Serve routing proposals (detected deposits, suggested forwards/refunds — read-only)
- Monitor deposit addresses for **outgoing** transactions (forward/refund detection)
- Match outgoing txs to pending proposals (by destination address and amount)
- Co-sign config updates (allowlist/cap changes) — **only when co-signing is enabled**
- Alert merchant on unauthorized outgoing transactions (unknown destination)
- Manage xpub registration (dashboard-only, not agent API)
- Fetch exchange rates directly from public APIs
- Dashboard UI for merchant to view invoices, payments, and manage settings

**What RIFT explicitly CANNOT do:**
- Cannot authorize or command any transfer
- Cannot modify enclave policy without merchant TOTP
- Cannot override enclave's signing decisions
- Cannot force the enclave to sign to an address not in the merchant's allowlist

### 4. Merchant's Phone (Config Authority)

**Role:** Primary (or sole) authority for all enclave configuration changes.

**Setup (one-time):**
1. Merchant enables enclave wallet in RIFT dashboard
2. Dashboard shows QR code (TOTP shared secret)
3. Merchant scans with Google Authenticator
4. Same shared secret is loaded into the enclave at provisioning time

**Usage:**
- Any allowlist change, spending cap change, or pause/resume requires the merchant to enter their current Google Authenticator 6-digit code in the RIFT dashboard.
- The code is included in the config update sent to the enclave.
- The enclave independently verifies the TOTP code using its copy of the shared secret.

**No custom app needed.** Standard Google Authenticator (or Authy, Microsoft Authenticator, any TOTP app).

### 5. RIFT Co-Signing Toggle (Merchant-Controlled)

The merchant controls whether RIFT has co-signing authority over enclave config changes.

**Dashboard setting:** `Settings → Enclave Security → RIFT Co-signing: [ON] / [OFF]`

```
Co-signing ON (default):
  Config changes require: RIFT server signature + merchant TOTP code
  3-system security (VM + RIFT + phone)
  RIFT has veto power — can block config changes
  Best for: merchants who want maximum security and trust RIFT

Co-signing OFF:
  Config changes require: merchant TOTP code only
  2-system security (VM + phone)
  Fully sovereign — RIFT has zero authority over the enclave
  Best for: merchants who want full independence
  ⚠ REDUCED SECURITY: VM + phone compromise = funds at risk (see risk section below)

Switching OFF requires: RIFT signature + TOTP (final dual-auth to confirm intent)
  + Dashboard shows explicit risk warning:
    "Disabling co-signing reduces security from 3-system to 2-system.
     If both your cloud VM and phone are compromised, an attacker could
     modify the allowlist and redirect funds. Are you sure?"
  + 24-hour cooldown before co-sign OFF takes effect (allows merchant to cancel if unauthorized)
  + Email notification sent immediately when co-sign OFF is requested
Switching ON requires: TOTP only (merchant voluntarily grants RIFT veto, immediate effect)
```

The toggle state is stored inside the enclave's encrypted config. Neither RIFT nor the VM can change it without proper authorization.

**RIFT server role by mode:**

| Capability | Co-signing ON | Co-signing OFF |
|-----------|---------------|----------------|
| Serve tasks | Yes (read-only) | Yes (read-only) |
| Watch chain | Yes | Yes |
| Dashboard UI | Yes | Yes |
| Co-sign config updates | **Yes (veto power)** | **No (zero authority)** |
| Block allowlist changes | **Yes** | **No** |
| Alert on anomalies | Yes | Yes |

---

## Seed Lifecycle

### Generation

```
Option A — Fresh seed generated inside enclave (RECOMMENDED):
  1. Enclave boots in provisioning mode → generates 24-word BIP39 mnemonic from /dev/urandom (Nitro hardware RNG)
  2. Encrypts with KMS → stores encrypted blob in S3
  3. Enclave produces attestation document with embedded xpub
  4. Merchant's browser: receives attestation, validates it against AWS Nitro PKI
     (client-side JS library verifies the attestation chain — no trust in RIFT or VM)
  5. Enclave returns seed words via attestation-wrapped encrypted channel:
     - Enclave generates ephemeral X25519 keypair, public key in attestation
     - Browser validates attestation, derives shared secret via ECDH
     - Seed words encrypted with shared secret, relayed through VM (VM sees only ciphertext)
     - Browser decrypts locally → displays seed words to merchant
  6. Merchant writes down paper backup
  7. Seed words NEVER exist in plaintext outside the enclave and the merchant's browser

Option B — Import existing seed (migration from desktop wallet):
  KMS-mediated import — seed never touches the VM:
  1. Merchant opens RIFT dashboard → "Import existing seed"
  2. Dashboard generates a KMS data key (client-side, using merchant's AWS credentials):
     - Calls KMS GenerateDataKeyPair → gets plaintext public key + encrypted private key
     - KMS policy: encrypted private key can only be decrypted by attested enclave
  3. Merchant's browser encrypts seed words with the plaintext public key (client-side RSA/ECIES)
  4. Encrypted seed uploaded to S3 (VM sees only ciphertext)
  5. Enclave boots → fetches encrypted seed from S3 → decrypts with KMS (attestation-gated)
  6. Enclave verifies seed is valid BIP39 → derives xpub → registers with RIFT
  7. Enclave re-encrypts seed with its own KMS envelope key → stores permanent blob in S3
  8. Temporary import blob deleted

  Security: VM never sees plaintext seed. Browser encrypts directly to a KMS-protected key
  that only the attested enclave can decrypt. Even if the VM intercepts the upload,
  it cannot decrypt without passing KMS attestation.
```

### At Rest (Enclave Not Running)

```
Encrypted seed blob → S3 bucket
  ├── AES-256-GCM encrypted
  ├── Decryption key held by KMS
  ├── KMS policy: only release to attested enclave with correct code hash
  ├── S3 Object Lock: Compliance mode, 1-year retention (undeletable)
  ├── S3 Versioning: ON
  ├── S3 MFA Delete: ON (requires physical MFA to delete)
  ├── Cross-region replication to second AWS region
  └── Size: ~200 bytes
```

### Boot Sequence

```
1.  EC2 instance starts
2.  Agent process starts, loads EIF into enclave
3.  Enclave boots → Nitro hypervisor measures code → generates attestation
4.  Enclave generates ephemeral Ed25519 signing keypair (session key)
5.  Enclave presents attestation to KMS:
    "I am enclave with code hash abc123, running in account 123456789"
6.  KMS validates:
    ✓ Code hash matches policy (PCR0 = abc123)
    ✓ Running in correct AWS account
    ✓ Signed by Nitro Attestation PKI
7.  KMS releases decryption key
8.  Enclave fetches encrypted seed blob from S3 (via parent VM relay)
9.  Enclave decrypts seed in sealed memory
10. Enclave fetches encrypted config blob from S3 (same KMS flow)
11. Enclave decrypts config → extracts config version (e.g., 42)
12. Anti-rollback check:
    a. Enclave queries RIFT (via VM) for expected config version (RIFT signs response)
    b. Enclave verifies RIFT signature on version response
    c. Compares: blob version 42 == RIFT expected 42 → proceed
    d. If mismatch → ROLLBACK DETECTED → refuse to start, alert
    e. If RIFT unreachable → DEGRADED MODE (see below)
13. Enclave derives xpub from seed
14. Enclave produces attestation document embedding: xpub + session public key
15. Attestation document sent to RIFT (via VM relay)
16. RIFT validates attestation (AWS Nitro PKI + correct PCR values)
17. RIFT extracts and stores: xpub (write-once) + session public key (per-boot)
18. If xpub already registered: RIFT verifies new xpub matches stored xpub
    ✗ Mismatch → ALERT: possible seed swap → refuse to connect
19. Enclave signals "ready" to agent process
20. Agent begins polling RIFT for tasks
```

### Degraded Boot Mode (RIFT Unreachable)

If RIFT is unreachable during boot (network issue, RIFT outage, or VM network tampering), the enclave must not be permanently locked out — that would let a VM attacker cause indefinite denial-of-service.

```
RIFT unreachable during anti-rollback check:
  1. Enclave retries RIFT query 3 times over 60 seconds
  2. If still unreachable → enter DEGRADED MODE:
     a. Accept the config blob from S3 (cannot verify version against RIFT)
     b. Tighten spending caps to 10% of normal values (limits blast radius if rollback occurred)
     c. Disable config changes entirely (no allowlist modifications until RIFT reconnects)
     d. Set alert flag: "DEGRADED — RIFT unreachable, version unverified"
     e. Continue polling RIFT in background every 60 seconds
  3. When RIFT reconnects:
     a. Verify config version retroactively
     b. If version matches → exit degraded mode, restore normal caps
     c. If version mismatch → ROLLBACK DETECTED → emergency lock + alert
     d. Log the degraded-mode period in audit trail

RIFT unreachable during steady-state operation:
  - Enclave continues signing with current config (no tightening needed — version was verified at boot)
  - Dual-control address verification falls back to enclave-only derivation
    (RIFT can't cross-check, but enclave derivation from seed is still correct)
  - Config changes blocked until RIFT reconnects
```

**Why this is safe:** Degraded mode accepts the blob but tightens caps to 10%, limiting the damage even in a worst-case rollback. The attacker gains limited throughput (10% caps) with old merchant-owned addresses — not a viable theft path. Once RIFT reconnects, the version is verified retroactively and any rollback is detected.

### Address Generation (Dual-Control Verification)

Every deposit address is independently derived by both the enclave and RIFT server.
Neither side trusts the other — both must agree before an address is used.

```
Invoice creation:
  1. RIFT determines next address index (e.g., 47)
  2. RIFT asks enclave via agent: "Derive deposit address at index 47"
  3. Enclave derives: m/44'/60'/0'/0/47 → address 0x...abc
  4. Enclave signs response with ephemeral session key:
     { index: 47, address: "0x...abc", signature: <Ed25519 sig> }
  5. VM relays signed response to RIFT (cannot forge — no ephemeral key)
  6. RIFT verifies enclave signature (using session pubkey from attestation)
  7. RIFT independently derives index 47 from its stored xpub copy → 0x...abc
  8. RIFT compares:
     ✓ Enclave signature valid (response authentic, not forged by VM)
     ✓ Enclave returned 0x...abc
     ✓ RIFT derived 0x...abc
     ✓ MATCH → address is valid → invoice created

  If SIGNATURE INVALID:
     ✗ VM tampered with response → BLOCKED immediately

  If ADDRESS MISMATCH:
     ✗ Enclave returned 0x...abc
     ✗ RIFT derived 0x...xyz
     ✗ ALERT: possible tampering → invoice creation BLOCKED
     ✗ Merchant notified immediately
```

**Why this works (BIP32 is deterministic):**

BIP32 HD derivation is a pure mathematical function: `xpub + index → address`. Given the same xpub and the same index, any machine in the world will derive the exact same address. No synchronization is needed beyond the one-time xpub registration.

The xpub is the shared state — like two people with the same multiplication table. If someone says "row 42", both get the same answer without calling each other. RIFT maintains the index counter (next invoice = current max + 1) and both sides derive independently.

**Anti-MITM guarantee:** Even though the VM relays all communication, it cannot forge enclave responses. Every response is signed by the enclave's ephemeral session key (established via remote attestation at boot). The VM can delay, drop, or replay responses — but it cannot modify them. RIFT verifies both the enclave signature (authenticity) and the xpub derivation (correctness).

**Why this matters:**
- VM intercepts and replaces address → enclave signature won't verify → BLOCKED
- Attacker replaces xpub in RIFT DB → RIFT derivation won't match enclave → BLOCKED
- Attacker replays old response → index mismatch or nonce mismatch → BLOCKED
- Attacker must compromise the enclave itself (hardware-impossible) to fake an address

**xpub registration is also attestation-protected:**
- At setup, enclave embeds the xpub directly in the Nitro attestation document
- RIFT validates the attestation (AWS Nitro PKI signature + correct PCR values)
- This proves the xpub came from legitimate enclave code, not from the VM
- Write-once database column (UPDATE blocked after initial registration)
- xpub is a public key — cannot be used to sign, only to derive addresses
- Even if leaked, attacker can only see addresses, never spend from them

### Runtime (Signing)

**Critical design:** RIFT sends proposals, not commands. The enclave independently validates every proposal against its own merchant-approved policy before signing. The enclave builds transactions internally — the VM/agent NEVER provides raw calldata.

```
1. Agent polls RIFT: GET /api/agent/proposals
   RIFT returns: { type: "forward", addressIndex: 47, destination: "T...exchange",
                   amount: "500", asset: "USDT", network: "TRON", invoiceId: "inv_123" }
   (This is a PROPOSAL — informational routing suggestion, not a command)

2. Agent relays proposal to enclave via vsock

3. Enclave validates proposal against its INTERNAL POLICY:
   ✓ Action type is "transfer" or "refund" (only allowed types)
   ✓ Destination in allowlist? → Yes (merchant's exchange address)
   ✓ Asset/network pair allowed? → Yes (USDT on TRON is in policy)
   ✓ Amount within per-tx cap? → Yes (< 50,000 USDT)
   ✓ Daily total within daily cap? → Yes (< 200,000 USDT today)
   ✓ Not a duplicate? → Yes (invoiceId not in recent-signed set)
   ✗ ANY check fails → REJECT proposal, log reason, do NOT sign

4. Enclave BUILDS the transaction internally:
   - Native transfer (TRX/ETH/MATIC): simple value transfer, zero calldata
   - ERC-20/TRC-20 transfer: enclave constructs transfer(to, amount) calldata
     using hardcoded method selector 0xa9059cbb + ABI-encoded params
   - Enclave has hardcoded token contract addresses per asset/network
   - NO other method selectors are ever produced (no approve, no transferFrom, etc.)

5. Enclave derives key: m/44'/195'/0'/0/47
6. Enclave signs the self-built transaction
7. Enclave returns signed tx bytes to agent (signed with ephemeral session key for RIFT verification)
8. Agent broadcasts to TronGrid RPC
9. RIFT server independently detects outgoing tx on chain → updates invoice status
```

**Why this matters for non-custodial posture:**
- A compromised RIFT cannot command the enclave to send funds anywhere
- RIFT can only suggest; the enclave's policy is the sole authority
- Even if RIFT sends a proposal with an attacker's address as destination, the enclave rejects it (not in allowlist)
- Even if RIFT inflates the amount, the enclave rejects it (exceeds per-tx or daily cap)
- The enclave has no concept of "trust RIFT" — it only trusts its own policy

**Whitelisted transaction types (exhaustive):**

| Intent | Method | Calldata |
|--------|--------|----------|
| `transfer` (native) | Value transfer | None (empty calldata) |
| `transfer` (ERC-20/TRC-20) | `transfer(address,uint256)` | `0xa9059cbb` + ABI params |
| `refund` (native) | Value transfer | None |
| `refund` (ERC-20/TRC-20) | `transfer(address,uint256)` | `0xa9059cbb` + ABI params |

**Explicitly blocked:** `approve`, `transferFrom`, `delegatecall`, arbitrary calldata, contract creation, self-destruct. The enclave has no code path to produce these — they literally do not exist in the signing logic.

### Shutdown / Crash

```
EC2 stops or crashes:
  → Enclave RAM wiped by hardware (seed gone from memory)
  → Encrypted blob safe in S3 (Object Locked, replicated)
  → On restart: boot sequence repeats, seed restored from S3 via KMS
  → Automatic recovery, no merchant intervention
  → Downtime: 1-2 minutes
```

---

## Enclave Internal Policy (Signing Authority)

The enclave is the **sole authority** that can authorize transfers. No external system — not RIFT, not the agent VM — can command the enclave to sign. The enclave only signs when a proposal matches ALL of the following merchant-approved rules stored inside its sealed memory.

### Policy Rules (Stored Inside Enclave)

```
1. Destination Allowlist
   - Whitelisted addresses per asset/network (exchange deposit addresses, refund addresses)
   - Proposal destination MUST be in this list
   - Changes require: TOTP (+ RIFT co-sign if enabled)

2. Asset/Network Whitelist
   - Allowed pairs: e.g., USDT:TRON, USDC:ETHEREUM, TRX:TRON, ETH:ETHEREUM
   - Proposal asset/network MUST be in this list

3. Per-Transaction Cap
   - Maximum amount per single transfer, per asset
   - e.g., USDT: 50,000; TRX: 50,000; ETH: 10
   - Proposal amount MUST be below cap

4. Daily Spending Cap
   - Maximum total amount per 24-hour rolling window, per asset
   - e.g., USDT: 200,000/day; TRX: 200,000/day
   - Running total MUST stay below cap after proposed transfer

5. Duplicate Detection
   - Each signed proposal identified by (invoiceId, type) tuple
   - Same (invoiceId, "forward") cannot be signed twice
   - Prevents replay of proposals by compromised VM

6. Action Type Whitelist
   - Only "transfer" (forward to exchange) and "refund" (return to customer) allowed
   - No other action types exist in enclave code

7. Token Contract Addresses (Hardcoded)
   - USDT on TRON: TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
   - USDC on TRON: TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8
   - USDT on Ethereum/Polygon: hardcoded per network
   - USDC on Ethereum/Polygon: hardcoded per network
   - Enclave ONLY produces transfer() calls to these exact contracts
   - No contract address can be provided by the proposal
```

### Proposal Validation Flow

```
Proposal arrives from agent (sourced from RIFT):
  │
  ├── action type in {transfer, refund}?  ─── No → REJECT
  ├── destination in allowlist?            ─── No → REJECT
  ├── asset:network in whitelist?          ─── No → REJECT
  ├── amount ≤ per-tx cap?                 ─── No → REJECT
  ├── daily total + amount ≤ daily cap?    ─── No → REJECT
  ├── (invoiceId, type) not already signed?─── No → REJECT (duplicate)
  │
  └── ALL PASS → build tx internally → derive key → sign → return
```

### Why RIFT Cannot Authorize Transfers

```
Scenario: Compromised RIFT sends malicious proposal
  { type: "transfer", destination: "attacker_address", amount: "999999", asset: "USDT" }

Enclave validation:
  ✗ "attacker_address" NOT in allowlist → REJECT (stops here)
  ✗ Even if somehow in allowlist: 999999 > per-tx cap → REJECT
  ✗ Even if amount is small: daily cap might be exhausted → REJECT

Scenario: Compromised RIFT floods proposals
  100 proposals for legitimate destination, each at per-tx cap

Enclave validation:
  ✓ First few pass (destination valid, amount valid)
  ✗ After daily cap reached → ALL remaining REJECT
  Maximum loss: one day's cap, then enclave refuses all further signing
```

### Operational Modes

| Mode | RIFT Role | Enclave Behavior | Best For |
|------|-----------|-----------------|----------|
| **Standard** (default) | RIFT sends proposals based on detected deposits | Enclave validates and signs matching proposals | Most merchants |
| **Restricted** | Same as standard, but tighter caps (10% of normal) | More conservative signing | High-security merchants |
| **Manual-only** | RIFT disabled; merchant manually triggers proposals via local agent CLI | Enclave signs only manually-initiated proposals | Maximum control |

All modes share the same enclave policy engine. The difference is who initiates proposals and how tight the caps are. The enclave's signing logic is identical regardless of mode.

---

## Configuration Management (Allowlist, Caps)

### Dual Authorization Protocol

Configuration changes follow different flows depending on the co-signing toggle:

**Co-signing ON (RIFT + TOTP, two-phase):**

Config changes use a two-phase protocol to prevent a compromised RIFT from swapping the payload while a TOTP code is valid.

```
Phase 1 — Initiate (TOTP code 1):
  1. Merchant requests change in RIFT dashboard
     "Add address T...xyz to allowlist"
  2. Dashboard prompts: "Enter Google Authenticator code"
     Merchant enters: 847291
  3. RIFT server creates config update message:
     {
       "action": "add_to_allowlist",
       "address": "T...xyz",
       "label": "Coinmania TRX deposit",
       "nonce": "random-unique-id",
       "timestamp": 1708123456,
       "totp_code": "847291",
       "phase": 1
     }
  4. RIFT server signs message with config private key
  5. Signed message relayed to enclave via agent VM
  6. Enclave validates RIFT signature + TOTP code
  7. Enclave queues the change as PENDING and returns a confirmation summary:
     { pending_action: "ADD T...xyz to allowlist", confirm_before: <90 seconds> }
     (response is signed with enclave's ephemeral key — VM can't forge it)

Phase 2 — Confirm (TOTP code 2, next 30s window):
  8. RIFT dashboard shows the enclave-signed confirmation to merchant:
     "Enclave will add T...xyz to allowlist. Enter next TOTP code to confirm."
  9. Merchant waits for next TOTP code (30s window rotation), enters: 159482
  10. RIFT sends confirmation:
      { "nonce": "same-nonce", "totp_code": "159482", "phase": 2 }
  11. Enclave validates:
      ✓ Nonce matches pending action
      ✓ TOTP code valid AND different from phase-1 code (must be next window)
      ✓ Within 90-second confirmation window
  12. All checks pass → allowlist updated inside enclave
  13. Updated config encrypted and saved to S3 (version counter incremented)
  14. Enclave returns attestation-signed confirmation of the change
  15. RIFT sends email notification to merchant:
      "Allowlist changed: added T...xyz. If you did not authorize this, contact support."
```

**Why two-phase defeats compromised-RIFT payload swap:**
- Phase 1: RIFT could swap the address before signing, but the enclave echoes the EXACT action back to the dashboard (enclave-signed, VM can't modify the signature)
- Phase 2: requires a DIFFERENT TOTP code (next time window), so a stolen phase-1 code can't confirm

**Independent verification channel (addresses compromised-dashboard risk):**

The enclave-signed confirmation from Phase 1 is a cryptographic blob the merchant can verify outside the RIFT dashboard. Two options (additive, not exclusive):

```
Option A — Verification deep-link (no custom app needed):
  1. Phase 1 response includes a URL: https://verify.rift.ge/config?sig=<enclave-signed-blob>
  2. verify.rift.ge is a STATIC page (hosted on separate infrastructure, e.g., GitHub Pages / Cloudflare Pages)
  3. Merchant opens URL on their PHONE (separate device from their desktop/RIFT session)
  4. Static page verifies the enclave signature using the enclave's public key
     (public key published in EIF source code — merchant can cross-check)
  5. Page displays: "Enclave received: ADD T...xyz to allowlist (version 43)"
  6. Merchant compares with what they requested — if different, do NOT enter TOTP2

  Security: Static verifier has no backend, no RIFT dependency, no server to compromise.
  Attacker would need to compromise GitHub Pages/Cloudflare AND RIFT simultaneously.

Option B — SMS notification (independent transport):
  1. Enclave generates action summary + version number
  2. Agent VM calls AWS SNS (using enclave's signed request, VM relays)
  3. Merchant receives SMS: "RIFT Enclave: ADD T...xyz to allowlist (v43). Reply CANCEL to abort."
  4. VM can intercept the SNS call, but:
     - SNS is configured in a SEPARATE AWS account (not the enclave's account)
     - Or: RIFT server sends the SMS (attacker needs both RIFT + phone network)
```

**Remaining gap (honest):** With standard TOTP, the code is not cryptographically bound to the action. The verification channel (deep-link or SMS) provides probabilistic defense — attacker must compromise the verification infrastructure too. For full cryptographic intent-binding, a **custom mobile app** is needed that signs the action hash with a device-local key and produces an action-bound OTP. This is a future enhancement.

**Defense summary for config change under compromised RIFT:**

| Layer | What it catches | Bypassed by |
|-------|----------------|-------------|
| Two-phase TOTP (different windows) | Same-window code reuse | Attacker waits for merchant's real action |
| Enclave-signed confirmation echo | VM modification of response | Compromised dashboard display |
| Static verification deep-link | Compromised dashboard display | Compromised static verifier infra (separate) |
| Email notification with action details | Silent config changes | Compromised email |
| SMS notification | Suppressed email | Compromised phone network |
| 1-hour config freeze after boot | Rollback-then-modify attacks | Waiting (but detection window) |

**Co-signing OFF (TOTP only, two-phase):**

```
Phase 1 — Initiate:
  1. Merchant requests change via any interface
  2. Enters TOTP code
  3. Config update message (unsigned by RIFT):
     { "action": "add_to_allowlist", "address": "T...xyz", ... "totp_code": "847291", "phase": 1 }
  4. Message relayed to enclave via agent VM
  5. Enclave validates TOTP → queues as PENDING → returns enclave-signed summary

Phase 2 — Confirm:
  6. Merchant sees enclave-signed confirmation (what the enclave actually received)
  7. Enters next TOTP code to confirm
  8. Enclave validates second TOTP + nonce match → applies change
  9. Email notification sent to merchant
```

### Configurable Parameters

| Parameter | Example | Co-signing ON | Co-signing OFF |
|-----------|---------|---------------|----------------|
| Allowlist addresses | Exchange deposit addresses per asset/network | RIFT sig + TOTP | TOTP only |
| Per-transaction cap | USDT: 50,000 | RIFT sig + TOTP | TOTP only |
| Daily spending cap | USDT: 200,000 | RIFT sig + TOTP |
| Emergency lock | Disable all signing | RIFT sig + TOTP |
| Emergency unlock | Re-enable signing | RIFT sig + TOTP |
| Add new asset/network | TRX on TRON | RIFT sig + TOTP |

### Replay Protection & Anti-Rollback

```
Enclave maintains:
  - Monotonic config version counter (increments on every config change)
  - Set of used nonces (persisted in encrypted config blob)
  - Timestamp of last accepted config update

Rejects:
  - Duplicate nonce → "already processed"
  - Timestamp more than 30 seconds old → "expired"
  - Timestamp before last accepted update → "stale"
  - Config version < expected version → "rollback attempt"
```

**Anti-rollback mechanism:**

Problem: S3 versioning retains old config blobs. A compromised VM could serve an older blob to the enclave on reboot, rolling back the nonce set and allowlist.

**Primary defense: RIFT as counter authority (stops VM-only rollback).**

On every config change, the enclave increments its version counter and includes it in the encrypted config blob saved to S3. RIFT also stores the latest config version number in its database.

```
Boot anti-rollback sequence:
  1. Enclave loads config blob from S3 (via VM relay)
  2. Enclave decrypts blob → extracts config version (e.g., 42)
  3. Enclave queries RIFT (via VM relay) for expected config version
  4. RIFT returns: "expected version = 42" (signed with RIFT config key)
  5. Enclave verifies RIFT signature and compares:
     ✓ Blob version 42 == RIFT expected 42 → proceed
     ✗ Blob version 38 < RIFT expected 42 → ROLLBACK DETECTED → refuse to start
  6. If VM blocks the RIFT query entirely → enclave refuses to start (fail-closed)
```

**Known limitation: RIFT + VM combined rollback.**

If an attacker controls both RIFT (config signing key) and VM (blob relay), they can serve an old blob together with a RIFT-signed old version number, bypassing the version check. This is an honest gap.

**Why the impact is bounded:**
- Rolled-back allowlist contains the merchant's own OLD exchange addresses (not attacker addresses)
- Attacker still cannot ADD new addresses to the allowlist without TOTP (two-phase, rate-limited)
- Rolled-back spending caps might be higher, but still finite
- The scenario where rollback enables theft is narrow: merchant previously had an address that was later removed because it was compromised, and attacker rolls back to re-enable it

**Additional mitigations:**
- **Config change email includes version number**: Merchant tracks "my enclave should be at version 42". If enclave reboots at version 38, merchant notices the mismatch via boot notification email.
- **1-hour config freeze after boot**: Enclave refuses ALL config changes for 1 hour after boot. This gives the merchant time to verify the boot notification. If the version is wrong, merchant can shut down the instance before the freeze expires.
- **Future: blockchain-anchored config hash**: Write `sha256(config_blob)` to a smart contract on every config change. On boot, enclave requests the latest on-chain hash (via VM relay) and verifies the blob matches. A compromised VM could fake the blockchain response, but verifying against a light client or multiple independent RPC endpoints makes forgery significantly harder. This converts the RIFT+VM rollback from "trivial" to "must also control multiple blockchain RPCs".

**TOTP brute-force protection (inside enclave):**

A compromised VM can attempt rapid TOTP guessing over vsock. The enclave enforces:

```
Rate limits (enforced in enclave, not bypassable by VM):
  - Max 3 TOTP attempts per 30-second window
  - After 5 consecutive failures: 15-minute lockout
  - After 10 consecutive failures: 1-hour lockout + alert flag set
  - After 25 consecutive failures: 24-hour lockout (max — NO permanent lockout)
  - Lockout timer resets after successful TOTP entry
  - Lockout state persisted in encrypted config blob (survives reboot)

Why NO permanent lockout:
  A compromised VM can spam bad TOTP attempts to force operational DoS.
  Permanent lockout converts an availability attack into a recovery emergency.
  Timed lockouts (max 24h) are sufficient defense — brute-force is still impractical:

Math: TOTP has 1,000,000 possible values (6 digits).
  Attacker gets 5 attempts, then 15-min lockout.
  Then 5 more, then 1-hour lockout.
  Then 5 more, then 24-hour lockout.
  15 guesses per 25+ hours = ~0.6 attempts/hour sustained.
  Brute force to 50% probability: ~95 years. Impractical.
  Meanwhile, 24-hour lockout is inconvenient but recoverable — merchant just waits.
```

A compromised VM cannot perform a rollback because:
- It can't modify the config blob (KMS-encrypted, can't decrypt without attestation)
- It can't fake RIFT's version response (RIFT signs with its config key)
- It can't skip the RIFT version check (enclave fails closed if RIFT unreachable)
- It would need to compromise BOTH S3 (serve old blob) AND RIFT (fake version) simultaneously

---

## RIFT Server: Proposal-Based Agent API

RIFT provides informational routing proposals; it cannot authorize transfers. Only merchant-approved enclave policy can authorize signatures.

### Current API → New API

| Endpoint | Current | New |
|----------|---------|-----|
| `GET /api/agent/tasks` | Returns pending tasks (commands) | **Renamed** → `GET /api/agent/proposals` (informational suggestions) |
| `GET /api/agent/status` | Returns config + RPC URLs | **Unchanged** — read-only |
| `POST /api/agent/tasks/[id]/complete` | Agent reports completion | **Removed** — server detects on chain |
| `POST /api/agent/tasks/[id]/fail` | Agent reports failure | **Removed** — server detects timeout/no tx |
| `POST /api/agent/tasks/[id]/progress` | Agent reports progress | **Removed** |
| `POST /api/agent/register-wallet` | Agent registers xpub | **Removed** — xpub via attestation at boot |
| `POST /api/agent/quotes` | Agent publishes exchange rates | **Removed** — server fetches public APIs directly |
| `POST /api/agent/status` | Agent reports VASP capabilities | **Removed** — configured in dashboard |
| `GET /api/agent/config-updates` | N/A | **New** — agent polls for signed config updates to relay to enclave |

### Proposal vs Command (Semantic Distinction)

```
OLD (command model — custodial risk):
  RIFT: "Forward 500 USDT to T...exchange"  → Agent: "Yes sir" → signs blindly
  Problem: RIFT controls fund movement

NEW (proposal model — non-custodial):
  RIFT: "Deposit detected. Suggest forwarding 500 USDT to T...exchange"
  Enclave: validates against internal policy → signs only if ALL rules pass
  Problem: none — enclave is sovereign, RIFT is advisory
```

The wire format can be similar, but the semantic contract is different: the enclave MUST independently validate every field. A proposal with a non-whitelisted destination or over-cap amount is silently rejected.

### Server-Side Transaction Detection

Instead of trusting the agent to report task completion, RIFT server independently watches the blockchain:

```
Forward detection:
  1. Worker scans deposit addresses for OUTGOING transactions
  2. Matches destination to known exchange addresses (from merchant's dashboard config)
  3. Matches amount to pending proposal
  4. Updates invoice: agentForwardTxHash, status, vaspStatus

Refund detection:
  1. Worker scans deposit addresses for OUTGOING transactions
  2. Matches destination to customer's fromAddress (from Payment record)
  3. Matches amount to pending refund proposal
  4. Updates refund: txHash, status → completed

Unknown outgoing tx:
  1. Worker detects outgoing tx to address NOT in allowlist and NOT a known refund
  2. Triggers alert: email/push to merchant
  3. Logs as severity=critical in audit log
  4. If co-signing ON: RIFT can initiate emergency lock (co-signed by RIFT — merchant still
     needs TOTP to unlock, but RIFT can lock unilaterally as the co-signer)
```

**Note on post-factum detection vs preventive controls:**

Chain monitoring is detective (after the fact), but the primary defense is PREVENTIVE:
- **Enclave allowlist** prevents signing to unauthorized addresses entirely
- **Per-transaction caps** limit maximum single-tx damage even to allowed addresses
- **Daily spending caps** limit total daily exposure
- **Two-phase config changes** with cooldown prevent rapid allowlist manipulation

Detection serves as defense-in-depth for cases where the allowlist itself was legitimately modified by an attacker who obtained sufficient authorization. The spending caps ensure that even in the worst case, the attacker cannot drain all funds in a single transaction — they are rate-limited by the daily cap, giving detection time to trigger an emergency lock.

```
Example: Daily cap = $200,000. Attacker somehow changes allowlist.
  → First unauthorized tx: up to $50,000 (per-tx cap)
  → RIFT chain scanner detects within ~60 seconds
  → Emergency lock triggered before second tx
  → Maximum loss: one per-tx cap amount, not total wallet balance
```

---

## Backup and Recovery

### Encrypted Seed Backup (S3)

```
Bucket: {merchant-id}-wallet-backup
Region: eu-central-1 (primary) + eu-west-1 (replica)

Objects:
  seed.enc.blob          — encrypted seed phrase (~200 bytes)
  config.enc.blob        — encrypted allowlist + caps + TOTP secret (~2KB)

Protection:
  ├── Object Lock: Compliance mode, 365-day retention
  ├── Versioning: ON (deleted objects recoverable)
  ├── MFA Delete: ON (physical MFA required to delete any version)
  ├── Cross-region replication: automatic to secondary region
  ├── Bucket policy: DENY s3:DeleteObject unless MFA present
  ├── IAM: VM role has s3:GetObject only (no delete/put)
  └── CloudTrail: alert on any delete/modify attempt

Encryption:
  ├── AES-256-GCM (envelope encryption)
  ├── Data key encrypted by KMS CMK
  ├── KMS CMK policy: decrypt only with valid Nitro attestation
  └── KMS CMK deletion: 30-day mandatory wait + MFA required
```

### Recovery Scenarios

| Scenario | Recovery | Downtime | Merchant action |
|----------|----------|----------|----------------|
| Enclave crashes | Auto-reboot, KMS attestation, decrypt from S3 | 1-2 minutes | None |
| EC2 instance terminated | New instance, load EIF, same S3 + KMS flow | 5-10 minutes | None (auto-scaling) |
| AWS region outage | Switch to secondary region, S3 replica + same KMS (multi-region key) | 10-30 minutes | None (if pre-configured) |
| S3 blob deleted (one region) | Restore from cross-region replica | Minutes | None |
| S3 blob deleted (all regions) | Import from paper backup | 1 hour | Merchant enters seed words |
| KMS key scheduled for deletion | Cancel within 30-day window (CloudTrail alert fires) | None if caught | Merchant cancels via AWS console |
| KMS key actually deleted (missed 30-day window) | Import from paper backup, create new KMS key | 1 hour | Merchant enters seed words |
| AWS account compromised | Object Lock prevents blob deletion; MFA prevents KMS changes; re-secure account | Variable | Merchant contacts AWS support |
| Total cloud destruction | Paper backup → new AWS account → fresh setup | Hours | Merchant enters seed words |
| Phone lost (Google Auth) | TOTP recovery codes (saved at setup) or re-provision from paper backup seed | Minutes | Merchant uses recovery codes |

### Paper Backup (Recommended)

```
Merchant's physical safe:
  ┌──────────────────────────────────────────┐
  │  RIFT Wallet Recovery Phrase              │
  │                                           │
  │  1. abandon    7. guitar                  │
  │  2. bicycle    8. horizon                 │
  │  3. cargo      9. igloo                   │
  │  4. dolphin   10. jungle                  │
  │  5. elephant  11. kangaroo                │
  │  6. frost     12. lemon                   │
  │                                           │
  │  TOTP Recovery Codes:                     │
  │  XXXX-XXXX-XXXX (one-time use)            │
  │  XXXX-XXXX-XXXX                           │
  │  XXXX-XXXX-XXXX                           │
  │                                           │
  │  AWS Account ID: 123456789012             │
  │  KMS Key ID: arn:aws:kms:eu-central-1:... │
  └──────────────────────────────────────────┘
```

Paper backup is **recommended but optional**. Without it, the S3 encrypted blob + KMS key become the single recovery path (still protected by Object Lock, MFA Delete, cross-region replication).

---

## Security Model

### Trust Boundaries

```
TRUSTS NOTHING:
  Enclave does not trust the VM OS, RIFT server, or network.
  It only trusts:
  1. Its own code (attested by hardware)
  2. AWS KMS (for initial seed decryption — attestation-gated)
  3. Dual-signed config updates (RIFT signature + TOTP)

RIFT SERVER:
  Does not trust the agent.
  Independently verifies all transactions on-chain.
  Cannot modify enclave config alone (needs TOTP).

AGENT VM:
  Pure relay. Has no secrets, no authority.
  If compromised: attacker can see tasks and attempt signing,
  but enclave enforces allowlist and caps.
```

### Attack Scenario Matrix

| # | Attack | Seed stolen? | Funds stolen? | Detected? |
|---|--------|-------------|--------------|-----------|
| 1 | Agent VM root access | No (enclave hardware isolation) | No (allowlist enforced) | Yes (anomalous behavior logged) |
| 2 | Agent VM + supply chain (malicious npm) | No | No | Yes |
| 3 | RIFT server compromised | No (seed not on RIFT) | No (can't change allowlist without TOTP) | Yes |
| 4 | AWS account credentials stolen (no MFA) | No (KMS needs attestation) | No (can't modify enclave) | Yes (CloudTrail) |
| 5 | AWS account + MFA device | **RISK** (can modify KMS policy → allow rogue EIF → extract seed) | **RISK** (full access if KMS policy changed) | Yes (CloudTrail) |
| 6 | Merchant's phone stolen | No (phone has TOTP only, no access to enclave/AWS) | No | No (no suspicious activity) |
| 7 | Agent VM + RIFT server | No | **Limited risk** (can rollback config to old allowlist, but can't add new addresses without TOTP; 1-hr boot freeze limits window) | Yes |
| 8 | Agent VM + phone | No | No (still need RIFT sig for allowlist) | Yes |
| 9 | RIFT server + phone | No (can't reach enclave without VM) | No | Yes |
| 10 | Agent VM + RIFT server + phone | No (enclave still isolates seed) | **Yes** (can change allowlist + sign) | Yes (on-chain) |
| 11 | Physical lab attack on CPU (nation-state) | Theoretical | Theoretical | No |
| 12 | Stolen laptop (current desktop wallet) | N/A (wallet not on laptop anymore) | N/A | N/A |
| 13 | Malware on merchant desktop | N/A (wallet not on desktop anymore) | N/A | N/A |

**Scenario 5** (AWS account + MFA) is an acknowledged trust anchor — see "Known Trust Anchors" below.

**Scenario 10** (all three compromised) is the only viable attack path through the application layer. It requires:
- SSH/RCE on the cloud VM (minimal attack surface)
- Breach of the RIFT web application on Railway
- Physical possession of or remote access to the merchant's phone
- All three simultaneously, before detection triggers emergency lock

### Known Trust Anchors (Honest Limitations)

**AWS account admin** is a trust anchor. A fully compromised AWS account (IAM admin + MFA) could theoretically:
1. Modify KMS key policy to remove PCR attestation requirements
2. Build and run a rogue EIF that extracts the seed
3. Decrypt the S3 blob directly

**Mitigations (defense-in-depth, not elimination):**
- **CloudTrail alerts**: Immediate notification on `kms:PutKeyPolicy`, `kms:CreateGrant`, `kms:ScheduleKeyDeletion` calls
- **AWS Organizations SCP** (recommended for high-value merchants): Service Control Policy at the organization level that DENY `kms:PutKeyPolicy` on the enclave KMS key. Requires a separate management account that the attacker must also compromise.
- **Separate KMS account** (optional): Run the enclave in account A, KMS key in account B. Cross-account KMS access via grants. Compromising either account alone is insufficient.
- **Time-delayed KMS policy changes**: The 30-day KMS deletion wait applies to the key itself, but policy changes take effect immediately. The CloudTrail alert is the primary detection mechanism.
- **RIFT as watchdog**: Even if the attacker extracts the seed, they must still broadcast transactions. RIFT's chain scanner will detect unauthorized outgoing transactions immediately.

**This is the same trust model as every cloud HSM** (CloudHSM, Azure Managed HSM, GCP Cloud HSM). The cloud account owner is always the root of trust. The difference: our architecture detects and alerts on this path, whereas most HSM setups don't monitor for policy changes.

For merchants who cannot accept this trust anchor, the remaining options are: dedicated physical HSM ($600+/month), or threshold wallet with no cloud dependency.

### Defense-in-Depth Layers

```
Layer 1: Network isolation
  └── VM: SSH key auth only, firewall (outbound HTTPS only)
  └── Enclave: no network at all (vsock only)

Layer 2: Hardware isolation
  └── Nitro Enclave: CPU-encrypted memory, unmeasurable by host OS

Layer 3: Cryptographic access control
  └── KMS: attestation-gated seed decryption
  └── Dual-signed config updates (RIFT + TOTP)

Layer 4: Application-level policy
  └── Enclave allowlist (destination addresses)
  └── Enclave spending caps (per-tx, daily)
  └── Replay protection (nonce + timestamp)

Layer 5: Independent monitoring
  └── RIFT chain scanner detects all outgoing transactions
  └── Unknown destinations trigger immediate alerts
  └── Anomaly detection (unusual timing, amounts, frequency)

Layer 6: Immutable backup
  └── S3 Object Lock (Compliance mode — physically undeletable)
  └── Cross-region replication
  └── MFA Delete
  └── KMS 30-day deletion wait

Layer 7: Availability resilience
  └── Degraded boot mode (RIFT unreachable → tightened caps, no permanent lockout)
  └── Timed TOTP lockouts only (max 24h, no permanent DoS)
  └── Daily AMI snapshots (fast VM recovery)
  └── S3 Object Lock (seed/config survive VM destruction)

Layer 8: Physical recovery
  └── Paper backup in merchant's safe
```

---

## Security Analysis

### Zero Application-Layer Single Points of Failure

The current desktop wallet has **one** single point of failure: the merchant's PC. If compromised, the seed is exposed and all funds can be stolen.

The enclave architecture has **zero application-layer** single points of failure. Every application-level attack requires compromising multiple independent systems. (AWS account admin is a known infrastructure trust anchor — see "Known Trust Anchors" in the Security Model section.)

```
Current architecture:
  Crack merchant PC → Game over (seed in memory or on disk)

Enclave architecture:
  Crack agent VM     → Allowlist blocks theft. Can't read enclave memory.
  Crack RIFT server  → No seed. Can't change allowlist (no TOTP).
  Steal phone        → Can't reach enclave. Useless alone.
  Crack VM + RIFT    → Can rollback config, but old addresses = merchant's own. Can't add new without TOTP.
  Crack VM + phone   → Still need RIFT sig (if co-sign ON). Funds safe.
  Crack RIFT + phone → Can't reach enclave without VM. Funds safe.
  Crack all three    → Only viable path. Nation-state level attack.
```

### Read-Only Isolation: Why Cracking One Node Can't Poison Others

The critical security property: **no node can modify another node's persistent state** in steady-state operation. All cross-boundary communication is either read-only or independently validated by the receiver.

```
                    READS from              WRITES to                    Controlled exceptions
                    ─────────               ─────────                    ─────────────────────
Enclave             S3/KMS (boot only)      vsock responses only         Config updates: validated
                    vsock requests          (never initiates outbound)   independently (TOTP + sig)
                    (proposals to validate)

Agent VM            RIFT (poll proposals)   Blockchain (signed txs)      xpub: write-once at setup
                    Enclave (vsock)                                      (attestation-protected)
                    RIFT config-updates

RIFT Server         Blockchain (watch)      Proposal queue (advisory)    Config co-signing: only when
                    Enclave xpub (once)     Config updates (for relay)   merchant initiates + TOTP
                    Enclave attestation
```

**Why these exceptions don't break the security model:**
- **xpub registration**: Write-once, attestation-protected. VM can't fake it (enclave embeds xpub in Nitro attestation document). RIFT validates AWS PKI signature before storing.
- **Proposals**: RIFT provides informational suggestions (detected deposits, suggested destinations). Enclave independently validates every proposal against its internal policy. A malicious proposal is silently rejected — RIFT cannot force a signature.
- **Config update relay**: Agent relays RIFT's signed config updates to enclave, but enclave independently validates RIFT signature + TOTP code + replay protection. A compromised agent can delay/drop but NOT forge valid config updates.
- **Blockchain writes**: The only outbound mutation. Gated by enclave policy (allowlist + spending caps). This is the irreducible minimum — someone must broadcast the transaction.

**Consequences:**
- Cracked RIFT → cannot force transfers (enclave validates proposals against its own policy, not RIFT's authority)
- Cracked agent → cannot poison RIFT (RIFT only watches blockchain, never trusts agent reports)
- Cracked agent → cannot poison the enclave (config updates require TOTP, which agent doesn't have)
- Cracked agent → cannot forge enclave responses to RIFT (responses are signed with ephemeral session key)
- Nobody can poison the enclave (hardware-sealed, no SSH, no shell, no debug; config changes require independent TOTP verification)

### Comparison: What Each Attack Gets You

| Attacker cracks... | What they get | What they CAN'T do |
|---|---|---|
| **RIFT Server** | Task queue, xpub (public keys only) | Sign transactions (no seed). Change allowlist (no TOTP). Steal funds. |
| **Agent VM** | Can see tasks, talk to enclave via vsock | Extract seed (hardware isolation). Change allowlist (no TOTP). Send to non-whitelisted addresses. |
| **Enclave** | Nothing — can't be cracked | Hardware-enforced isolation. Even AWS can't read it. No SSH, no shell, memory encrypted by CPU. |
| **Merchant's phone** | TOTP codes | Reach enclave (no network path to vsock). Useless alone. |
| **RIFT + Agent VM** (both) | Full read access, can request signatures, can rollback config | Can't ADD new addresses without TOTP. Rollback re-enables old (merchant-owned) addresses only. 1-hr boot freeze limits window. |
| **Agent VM + Phone** (both) | vsock access + TOTP | If co-sign ON: still need RIFT sig. If co-sign OFF: this is the one 2-of-3 combo that works. |
| **RIFT + Phone** (both) | Config signing + TOTP | Can't reach enclave (no vsock access without VM). |
| **All three** | Full control | **Only viable attack path** — requires nation-state-level coordinated attack on three independent systems. |

### Before vs After

| Scenario | Current (Desktop) | Enclave Architecture |
|---|---|---|
| Crack merchant PC | **Game over** — seed in memory | Get vsock access, but allowlist blocks theft |
| Know password | Decrypt seed from disk | No password — no seed on disk anywhere |
| Malware on PC | Steal seed from process memory | Can't read enclave memory (hardware) |
| Compromised npm dependency | Steal seed via supply chain | Enclave runs fixed EIF image, no npm/node inside |
| RIFT server hacked | Can't steal seed (never had it) | Same — plus can't change allowlist |
| Laptop stolen | Seed on disk (encrypted) | N/A — wallet not on laptop anymore |
| All software defenses bypassed | Seed exposed | Hardware still protects (CPU-encrypted memory) |

---

## Comparison with Other Approaches

| Property | Current Desktop | Cloud VM (no enclave) | Cloud HSM ($600/mo) | Threshold Wallet | **Enclave + Dual Auth** |
|----------|----------------|----------------------|--------------------|-----------------|-----------------------|
| Seed extractable by OS root | Yes | Yes | No | N/A (split) | **No** |
| Survives compromised machine | No | No | Yes | Yes | **Yes** |
| Survives compromised RIFT | Yes | Yes | Yes | Yes | **Yes** |
| Automated signing | Yes | Yes | Yes | Yes | **Yes** |
| Merchant sovereign | Yes | Yes | Partial (cloud HSM vendor) | Yes | **Yes** (merchant owns AWS) |
| Allowlist enforced in hardware | No | No | Yes (some HSMs) | No | **Yes** |
| Single point of failure | **1 (PC)** | **1 (VM)** | **0** | **0** | **0** |
| Monthly cost | $0 | $5 | $600 | $0 | **~$35** |
| Complexity to build | Done | Low | Medium | High | **Medium** |
| BIP32 HD support | Yes | Yes | Yes | Yes | **Yes** |

---

## Implementation Phases

### Phase 1: Headless Agent (2-3 weeks)

Extract the signing and polling logic from the Electron app into a standalone headless Node.js service that can run on a cloud VM without Electron/GUI dependencies.

**Deliverables:**
- `wallet-agent/src/headless/` — standalone entry point
- Same poller, executor, signer logic — just no Electron shell
- Configuration via environment variables or config file
- Systemd service file for Linux deployment
- Docker container for easy deployment
- Existing Electron app continues to work (no breaking changes)

**Files:**
- `wallet-agent/src/headless/index.ts` — entry point
- `wallet-agent/src/headless/config.ts` — env-based config (replaces electron-store for headless mode)
- `wallet-agent/Dockerfile.headless` — container build
- `wallet-agent/systemd/rift-agent.service` — systemd unit

### Phase 2: Read-Only Agent API (2-3 weeks)

Remove all write endpoints from the agent API. Add server-side outgoing transaction detection.

**Deliverables:**
- Remove or disable: `/api/agent/tasks/[id]/complete`, `fail`, `progress`
- Remove: `/api/agent/register-wallet`, `/api/agent/quotes`, `POST /api/agent/status`
- Add xpub registration to merchant dashboard settings UI
- Add exchange deposit address configuration to dashboard
- Server fetches exchange rates directly from public APIs
- Worker scans deposit addresses for outgoing transactions
- Worker matches outgoing txs to pending proposals and updates status
- Alert system for unknown outgoing transactions

**Files:**
- `src/app/api/agent/tasks/route.ts` — GET only
- `src/app/dashboard/settings/wallet/` — xpub + exchange address config UI
- `worker/src/jobs/outgoing-scan.ts` — new outgoing tx scanner
- `src/services/tx-matcher.ts` — match outgoing txs to tasks

### Phase 3: Nitro Enclave Integration (3-4 weeks)

Build the signing enclave and integrate with the headless agent.

**Deliverables:**
- Enclave application (Rust or Node.js) with BIP32 + signing + allowlist
- KMS attestation-based seed decryption
- S3 encrypted seed backup with Object Lock
- vsock communication protocol between agent and enclave
- Enclave build pipeline (Docker → EIF)
- Deployment automation (Terraform/CDK for EC2 + KMS + S3)

**Files:**
- `wallet-agent/enclave/` — enclave source code
- `wallet-agent/enclave/Dockerfile` — enclave build
- `wallet-agent/enclave/src/signer.rs` — BIP32 + secp256k1 signing
- `wallet-agent/enclave/src/policy.rs` — allowlist + caps + TOTP verification
- `wallet-agent/enclave/src/kms.rs` — KMS attestation + S3 seed backup
- `wallet-agent/infra/` — Terraform/CDK for AWS resources
- `wallet-agent/src/headless/enclave-client.ts` — vsock communication

### Phase 4: Dual Authorization Config (1-2 weeks)

Add TOTP-based dual authorization for enclave configuration changes.

**Deliverables:**
- TOTP setup flow in RIFT dashboard (QR code generation)
- Config signing endpoint in RIFT server
- TOTP verification inside enclave
- Replay protection (nonce + timestamp)
- Allowlist management UI in dashboard
- Spending cap management UI in dashboard
- Emergency lock/unlock from dashboard

**Files:**
- `src/app/api/agent/enclave-config/route.ts` — config signing endpoint
- `src/app/dashboard/settings/enclave/` — allowlist, caps, TOTP setup UI
- `wallet-agent/enclave/src/config.rs` — dual-auth config update handler

### Phase 5: Monitoring and Alerts (1-2 weeks)

**Deliverables:**
- Outgoing transaction monitoring with destination matching
- Unknown destination alerts (email, dashboard notification)
- Automatic emergency lock on repeated unknown outgoing txs
- Dashboard: real-time enclave status, signing history, allowlist view
- CloudTrail integration: alerts on KMS/S3 suspicious activity
- Health check: enclave heartbeat monitoring

---

## AWS Resource Summary

| Resource | Purpose | Monthly Cost |
|----------|---------|-------------|
| EC2 `c5.xlarge` (enclave-capable) | Agent VM + Nitro Enclave | $30-50 |
| KMS CMK (symmetric, multi-region) | Seed encryption key | $1 |
| S3 bucket (Object Lock, cross-region) | Encrypted seed + config backup | $0.01 |
| IAM roles + policies | Access control | Free |
| CloudTrail | Audit logging | Free (first trail) |
| **Total** | | **~$31-51/month** |

### IAM Roles (Separation of Duties)

```
Role: rift-enclave-vm (instance profile, no human access)
  ├── kms:Decrypt (with attestation condition only)
  ├── s3:GetObject on backup bucket
  └── Nothing else — no S3 delete, no KMS admin, no EC2 management

User: merchant-ops (day-to-day operations, MFA required)
  ├── ec2:StartInstances, ec2:StopInstances, ec2:DescribeInstances
  ├── s3:GetObject (read-only backup access)
  ├── cloudwatch:*, logs:* (monitoring)
  └── NO kms:PutKeyPolicy, NO iam:* (cannot modify security)

User: merchant-security (infrastructure changes, MFA required)
  ├── kms:PutKeyPolicy (MFA required + CloudTrail alert)
  ├── kms:ScheduleKeyDeletion (MFA required + CloudTrail alert)
  ├── s3:DeleteObject (MFA required — but Object Lock still blocks)
  ├── iam:* (role management)
  └── NO ec2:RunInstances (cannot launch rogue instances)

Recommended: AWS Organizations SCP on enclave account:
  ├── DENY kms:PutKeyPolicy unless principal = merchant-security
  ├── DENY ec2:RunInstances with enclave options unless instance profile = rift-enclave-vm
  └── Requires separate management account (attacker must compromise two AWS accounts)
```

The separation means a single compromised IAM user cannot both modify KMS policy AND run a rogue EIF. An attacker needs `merchant-security` (to change KMS policy) AND `merchant-ops` or direct EC2 access (to run the rogue enclave) — or root account access (mitigated by Organizations SCP).

### AWS Account Access Hardening

**How often the merchant needs AWS access:**

```
Initial setup:     Once (deploy CloudFormation/Terraform template)
Code updates:      When enclave EIF is updated (monthly or quarterly)
                   → merchant-security user approves new PCR values in KMS policy
Emergency:         Instance recovery, key rotation (rare)
Day-to-day:        NEVER — enclave runs autonomously, RIFT dashboard is the UI
```

The merchant barely touches AWS. Less access = less attack surface.

**Access method requirements:**

```
REQUIRED:
  ✓ IAM Identity Center (SSO) or federated login — short-lived sessions (1 hour max)
  ✓ Hardware MFA on root account (YubiKey or similar — phishing-resistant)
  ✓ Hardware MFA on merchant-security user (the only user that can touch KMS)
  ✓ TOTP MFA acceptable on merchant-ops user (lower privilege)

BANNED:
  ✗ Static access keys (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) — NEVER create these
  ✗ Long-lived console sessions (max 1 hour)
  ✗ Root account usage for anything except initial setup and break-glass
  ✗ Any CI/CD pipeline with AWS credentials for this account
  ✗ AWS credentials stored in files, env vars, scripts, or git repos
```

**Real-world attack vectors and how they're blocked:**

| Attack Vector | How common | Our defense | Result |
|---|---|---|---|
| Static keys leaked in git/CI/logs | Very common | Keys don't exist — banned entirely | **Blocked** |
| Phishing console login | Common | Hardware MFA (YubiKey) — can't phish a physical device | **Blocked** |
| Email compromise → password reset | Common | Password reset can't bypass MFA; root email should be a dedicated alias (not personal) | **Blocked** |
| SSRF on EC2 → steal instance role | Common | IMDSv2 enforced + instance role has no KMS admin perms | **Blocked** (role is useless for escalation) |
| Session token theft (browser malware) | Possible | 1-hour session max; merchant rarely logs in | **Limited window** |
| Social engineering AWS support | Rare | AWS support PIN + MFA; support can't remove MFA | **Very difficult** |
| Compromised laptop with saved session | Possible | Short sessions + hardware MFA for re-auth | **Limited window** |
| Compromised CI/CD pipeline | Common | No CI/CD pipeline touches this account | **N/A** |
| AWS insider threat | Extremely rare | Not in our threat model (same for every cloud service) | **Accepted risk** |

**Why this is hard to crack:**

```
To compromise the AWS account, attacker needs ALL of:
  1. Know which AWS account (account ID not public)
  2. Know the IAM username (not public)
  3. Have the password (phishing, breach, or keylogger)
  4. Have the hardware MFA device (physical theft — YubiKey in merchant's pocket)
  5. Do steps 3+4 simultaneously within a 1-hour session window

Compare to cracking the merchant's PC (current desktop wallet):
  1. Malware, phishing link, or remote exploit — one of many common vectors
  → Done. Seed exposed.
```

**Setup checklist (one-time, during initial deployment):**

```
□ Create dedicated AWS account (not shared with other workloads)
□ Set root account email to a dedicated alias (e.g., aws-enclave@merchant.com)
□ Enable hardware MFA on root account (YubiKey)
□ Store root credentials + MFA recovery in physical safe (never use day-to-day)
□ Create merchant-ops IAM user with TOTP MFA
□ Create merchant-security IAM user with hardware MFA (YubiKey)
□ Verify: NO static access keys exist on any user (check IAM console)
□ Enable IMDSv2 as default for all EC2 instances (account-level setting)
□ Enable CloudTrail in all regions (free first trail)
□ Configure EventBridge alerts for KMS/IAM/EC2 sensitive API calls
□ Set console session duration to 1 hour max
□ Deploy enclave via CloudFormation template (one-click)
□ Set AWS support PIN (Settings → Account → Support PIN)
□ (Optional) Create AWS Organization with SCP guardrails
```

### IAM Hardening Checklist

```
Must-have (near-zero cost):
  ✓ VM instance role: ONLY s3:GetObject + attested kms:Decrypt (nothing else)
  ✓ Enforce IMDSv2 on EC2 (blocks SSRF metadata token theft)
  ✓ No long-lived IAM access keys — use IAM Identity Center / SSO
  ✓ MFA enforced on all human IAM users (hardware key or TOTP)
  ✓ CloudTrail enabled (free first trail) with EventBridge alerts on:
    - kms:PutKeyPolicy, kms:CreateGrant, kms:ScheduleKeyDeletion
    - ec2:TerminateInstances, ec2:RunInstances (with enclave options)
    - iam:CreateUser, iam:AttachUserPolicy, iam:PutRolePolicy
    - sts:AssumeRole (anomalous principals)
  ✓ S3 bucket policy: explicit DENY s3:DeleteObject, s3:PutBucketPolicy for VM role
  ✓ Daily encrypted AMI snapshot (automated, pennies/month) + recovery runbook
```

### Cost-Tiered Security Controls

| Priority | Control | Monthly Cost | What it defends |
|----------|---------|-------------|-----------------|
| **Must-have** | Minimal VM IAM role | $0 | Prevents VM → KMS/S3 escalation |
| **Must-have** | IMDSv2 enforcement | $0 | Blocks SSRF metadata theft |
| **Must-have** | MFA on human IAM users | $0 | Stops password-only account takeover |
| **Must-have** | CloudTrail + EventBridge alerts | $0 (free tier) | Detects KMS/IAM/EC2 anomalies |
| **Must-have** | S3 Object Lock + versioning | $0.01 | Immutable seed backup |
| **Must-have** | Daily AMI snapshots | $0.50 | Fast VM recovery after DoS |
| **Must-have** | No permanent TOTP lockout | $0 | Prevents VM-induced DoS |
| **Must-have** | Degraded boot mode | $0 | Prevents RIFT-outage DoS |
| **Should-have** | Separate IAM users (ops vs security) | $0 | Limits blast radius per credential |
| **Should-have** | No static IAM access keys | $0 | Eliminates key leak vector |
| **Nice-to-have** | AWS Organizations + SCP | $0 (but needs 2nd account) | Prevents root account escalation |
| **Nice-to-have** | Separate KMS account | $1 | Cross-account seed protection |
| **Nice-to-have** | Multi-region warm standby | $30-50 | < 10 min recovery from region outage |
| **Future** | Blockchain-anchored config hash | gas fees (~$0.10/change) | Full RIFT+VM rollback prevention |
| **Future** | Custom mobile app (intent-binding) | Dev cost | Cryptographic config confirmation |

---

## EIF Governance (Attestation Policy Management)

The KMS key policy contains the allowed PCR values (hashes of the enclave image). When enclave code is updated, the PCR values change. Updating the KMS policy to allow new PCR values is a critical operation — a malicious EIF image with a valid KMS policy could extract the seed.

### Who Can Update PCR Values

```
Allowed: merchant-security IAM user (MFA required)
NOT allowed: merchant-ops, rift-enclave-vm, or any automated process

CloudTrail alert fires on every kms:PutKeyPolicy call.
```

### Update Process (Code Release)

```
1. RIFT publishes new enclave source code (open-source, auditable)
2. RIFT publishes the pre-built EIF and its PCR values
3. Merchant (or merchant's auditor) can independently verify:
   a. Clone the source repo
   b. Build the EIF locally using the reproducible build (Docker → nitro-cli build-enclave)
   c. Compare PCR values: locally-built == RIFT-published
   d. If match → code is authentic, safe to approve
4. Merchant updates KMS policy with new PCR values:
   a. merchant-security user logs in (MFA required)
   b. Adds new PCR0 value to KMS key policy condition
   c. (Optional) Removes old PCR0 after transition period
5. New EIF deployed → enclave reboots → KMS validates new PCR → seed decrypted
```

### Safeguards Against Malicious Image Rollout

| Threat | Defense |
|--------|---------|
| RIFT publishes malicious EIF | Merchant verifies via reproducible build before approving KMS policy |
| Attacker modifies EIF on VM | PCR hash won't match KMS policy → KMS refuses decryption → enclave can't start |
| Merchant blindly approves KMS update | CloudTrail alert + email notification on policy change. Recommended: merchant designates a second person to verify code changes (separation of duties within the merchant org) |
| Attacker compromises merchant-security IAM + builds rogue EIF | Must also have MFA device. SCP can require approval from management account. CloudTrail detects immediately. |
| Supply chain attack on build toolchain | Reproducible build pinned to specific toolchain versions. Multiple independent builds should produce identical PCR values. |

### Transition Period (Dual PCR)

During code updates, both old and new PCR values are allowed in the KMS policy simultaneously (transition window). This allows rolling restarts without downtime. After all enclaves are upgraded, old PCR values are removed.

```
Timeline:
  Day 0: New code published, merchant verifies
  Day 1: KMS policy updated to allow BOTH old and new PCR values
  Day 2: EIF updated, enclave reboots with new code
  Day 3: Merchant removes old PCR value from KMS policy
  Day 7: If old PCR not removed, CloudTrail reminder alert
```

### RIFT-Managed vs Self-Managed Merchants

| | RIFT-managed | Self-managed |
|---|---|---|
| Who publishes EIF | RIFT | Merchant builds from source |
| Who verifies PCR | Merchant (recommended) | Merchant |
| Who updates KMS policy | Merchant (always — RIFT never has KMS access) | Merchant |
| Auto-update possible | No — merchant must approve every KMS policy change | No |

Key principle: **RIFT never has access to the merchant's KMS key policy.** Even in the managed model, the merchant must manually approve PCR changes. This prevents RIFT from silently deploying a rogue enclave.

---

## Migration Path (Desktop → Enclave)

### For Existing Merchants

```
1. Merchant enables "Cloud Wallet" in RIFT dashboard
2. Dashboard generates AWS CloudFormation/Terraform template with merchant's config
3. Merchant deploys to their AWS account (one-click or guided setup)
4. Enclave boots → merchant enters existing seed phrase via secure provisioning
5. Seed encrypted → backed up to S3 → enclave ready
6. Merchant configures allowlist (exchange addresses) + caps in dashboard
7. Merchant scans TOTP QR code with Google Authenticator
8. RIFT switches this merchant's task routing to cloud agent
9. Desktop Electron agent can be decommissioned

Desktop wallet agent remains available as:
  - Setup tool (seed generation, xpub export)
  - Fallback for merchants who prefer local signing
  - Development/testing
```

### Backwards Compatibility

Both desktop (Electron) and cloud (enclave) wallet agents are supported. Merchants choose their security model:

| Mode | Security | Cost | Setup |
|------|----------|------|-------|
| Desktop agent (current) | Password + AES encryption | $0 | Download app |
| Cloud agent (no enclave) | Isolated VM, same encryption | $5/month | Deploy VM |
| Cloud agent (with enclave) | Hardware-isolated, dual auth | $35/month | Deploy to AWS |

Each mode uses the same RIFT API. The server doesn't care how the agent signs — it only watches the chain for results.

---

## Open Questions

1. **Enclave language:** Rust (most secure, best for crypto) vs Node.js (reuse existing code). Rust recommended for the enclave; the outer agent stays Node.js.

2. **TRON support in enclave:** Need secp256k1 + Base58Check for TRON addresses. Standard crypto libraries support this.

3. **Multi-merchant enclave:** One enclave per merchant, or shared enclave with tenant isolation? Per-merchant is simpler and more secure. Shared reduces cost but adds isolation complexity.

4. **Smart contract wallets (future enhancement):** Adding on-chain allowlist enforcement (ERC-4337) as a second layer on top of enclave enforcement. This provides defense even if the enclave itself is somehow bypassed.

5. **Merchant AWS account setup:** Provide CloudFormation template vs Terraform vs guided CLI wizard. Consider merchants who are not AWS-savvy.

6. **Email notification delivery:** Config change email notifications should ideally be sent by a channel the attacker cannot suppress (not through RIFT if RIFT is compromised). Options: enclave triggers email via AWS SES directly (through VM relay but using enclave-signed API calls), or merchant configures a secondary notification channel (SMS, Telegram bot).

---

## Resolved Design Decisions

Previously open, now resolved:

- **Seed provisioning:** Resolved. Option A (generate inside enclave, display via attestation-encrypted channel to browser) for new merchants. Option B (KMS-mediated import, browser encrypts to KMS key that only attested enclave can decrypt) for migration. See "Seed Lifecycle > Generation" section.

- **Transaction signing interface:** Resolved. Enclave builds transactions internally from high-level intents. VM never provides raw calldata. Only `transfer(address,uint256)` method selector (0xa9059cbb) is produced for token transfers. No approve, transferFrom, or arbitrary calldata paths exist. See "Runtime (Signing)" section.

- **VM MITM on address derivation:** Resolved. Enclave signs all responses with ephemeral session key (established via remote attestation at boot). RIFT validates enclave signatures before trusting any response. See "Remote attestation" and "Address Generation" sections.

- **Config state rollback:** Mostly resolved. Monotonic version counter + RIFT as counter authority stops VM-only rollback. Known gap: RIFT+VM combined rollback is possible but impact is bounded (old allowlist = merchant's own old addresses, can't add new without TOTP). Mitigated by 1-hour config freeze after boot + boot notification email. Future: blockchain-anchored config hash for full independence. See "Anti-Rollback" section.

- **TOTP brute-force:** Resolved. Enclave enforces rate limiting (3 attempts per 30s window, escalating lockout). See "TOTP brute-force protection" section.

- **TOTP intent-binding:** Partially resolved. Two-phase config protocol (initiate with TOTP1, confirm with TOTP2 from next window) + enclave-signed action echo + static verification deep-link (verify.rift.ge on separate infrastructure) + email/SMS notifications. Known limitation: standard TOTP is not cryptographically intent-bound; verification relies on merchant checking an independent channel. Future: custom mobile app for cryptographic intent-binding. See "Independent verification channel" section.

- **EIF governance:** Resolved. Defined update process: reproducible builds, merchant verifies PCR values independently, merchant-security IAM user approves KMS policy changes (MFA required), RIFT never has KMS access. Dual-PCR transition window for rolling updates. CloudTrail alerts on all policy changes. See "EIF Governance" section.

---

## Future: Production Hardening

### SSH-less Access (SSM Session Manager)
- Replace SSH key (.pem) access with **AWS Systems Manager Session Manager**
- No .pem file on local machine — eliminates risk of key theft from compromised workstation
- No SSH port (22) needed — close it entirely in security group, reducing attack surface
- Full audit logging of all terminal sessions in CloudTrail
- Access controlled via IAM policies (MFA-gatable)
- Implementation: SSM agent is pre-installed on Amazon Linux 2023; just needs IAM instance profile with `AmazonSSMManagedInstanceCore` policy
- Merchant connects via: `aws ssm start-session --target INSTANCE_ID` or AWS Console → EC2 → Connect → Session Manager

### Seed Backup & Recovery
- Merchant **must** back up mnemonic (12/24 words) offline before importing into enclave
- KMS-encrypted seed snapshot can be backed up to S3 as secondary recovery mechanism
- Recovery flow: launch new enclave → re-import seed via KMS-mediated import → verify xpub matches server records

### Automated Updates
- Agent auto-update check on startup: query `GET /api/agent/download` for latest version tag
- Compare against local version file; prompt merchant via TUI to approve update
- Systemd service restart after update
