# Enclave — Rust Signing Core

Rust signing core for AWS Nitro Enclaves. Holds the merchant's seed phrase in CPU-encrypted enclave RAM that even root on the host VM cannot read.

## What it does

- **BIP32 HD key derivation** — EVM (m/44'/60'/0') and TRON (m/44'/195'/0')
- **secp256k1 transaction signing** — EVM (RLP + EIP-1559) and TRON (protobuf)
- **Policy engine** — destination allowlists, per-tx/daily caps, duplicate detection
- **TOTP verification** — for config changes, with progressive rate limiting
- **Attestation** — Nitro NSM attestation with Ed25519 session key signing
- **KMS seed import** — encrypted seed blob decrypted via agent-relayed KMS Decrypt (Recipient attestation binds the decrypt to this enclave's PCR0)

## Wire Protocol

Length-prefixed JSON over **vsock** (the only transport — the previous TCP dev-mode
transport was removed with the Pillar 4 local-signing wipe):

- 4-byte big-endian length prefix + JSON payload (max 1MB)
- Every response is a `SignedEnvelope` with Ed25519 session signature
- Agent verifies signatures against the session key from the attestation document
- KMS data-key handoff uses `ciphertext_for_recipient` exclusively — the old
  `plaintext_data_key` fallback field no longer exists in either the Rust or
  TypeScript protocol definitions

## Building

```bash
# Production (vsock, Nitro NSM) — THE ONLY SUPPORTED BUILD
cargo build --release --target x86_64-unknown-linux-musl --features nitro

# EIF image for Nitro
./build-eif.sh
```

There is no dev/test binary anymore. A plain `cargo build` (without
`--features nitro`) compiles but the resulting binary prints an error on
startup and exits with status 1 — it has no listener.

## What was removed

The following paths existed in earlier versions and were wiped as part of
the Pillar 4 hardening. If you're reading this because you found a
reference to one of them in a comment or doc, here's the authoritative
list — do NOT re-introduce any of these:

- `dev` Cargo feature
- `--dev` flag on `build-eif.sh`
- `cargo run -- --dev` (there is no TCP listener)
- `RIFT_ENCLAVE_DEV=1` runtime env var (the agent no longer reads it)
- `Request::ImportSeedDev { mnemonic }` protocol variant (cleartext seed import)
- `handle_import_seed_dev` handler
- `KmsRelayResponse.plaintext_data_key` fallback field
- `skipSignatureVerification` VsockClient option on the agent side

The enclave refuses to process any of these — most of them don't exist in
the type system at all anymore, so a request carrying them fails at serde
deserialization before reaching a handler.

## Source Layout

| File | Purpose |
|------|---------|
| `main.rs` | vsock listener, message dispatch loop |
| `vsock.rs` | Length-prefixed JSON protocol |
| `protocol.rs` | Request/Response serde types |
| `signer.rs` | BIP32 HD derivation + secp256k1 |
| `evm_tx.rs` | EVM transaction building (RLP + sign) |
| `tron_tx.rs` | TRON transaction building (protobuf + sign) |
| `policy.rs` | Allowlist, per-tx/daily caps, dedup |
| `totp.rs` | TOTP verification + rate limiting |
| `config.rs` | Config state, version counter, serialization |
| `attestation.rs` | NSM attestation + Ed25519 session key |
| `kms.rs` | KMS decrypt via agent relay |
| `crypto.rs` | AES-GCM, keccak256, sha256, hash160 |
