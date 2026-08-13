/**
 * BIP-39 mnemonic generation + validation for the enclave-wallet agent.
 *
 * These two functions are the ONLY runtime seed-material helpers the agent
 * is permitted to hold. They operate on the plaintext mnemonic string only
 * during the initial /setup-seed flow:
 *
 *   1. `generateSeedPhrase()` — produces a random 12-word BIP-39 mnemonic
 *      from 128 bits of OS entropy, returned to the browser once so the
 *      user can write it down. Never stored by the agent.
 *
 *   2. `validateSeedPhrase()` — full BIP-39 validation (word list membership
 *      + checksum) on the mnemonic submitted to /setup-seed before it is
 *      handed to the enclave for KMS encryption. Rejects typos, wrong word
 *      count, and invalid checksums before any destructive action runs.
 *
 * After /setup-seed the agent never sees the mnemonic again — the enclave
 * holds it (decrypted via KMS+PCR0 attestation) and all signing/derivation
 * happens inside the enclave. See Pillar 1.
 *
 * Extracted from the deleted `wallet/keystore.ts` alongside the removal of
 * all local-mode vault handling (encryptSeed, decryptSeed, deriveVaultKey,
 * HD derivation, etc.), which was runtime-reachable dead code — the
 * production agent never took those paths, but their presence was a
 * Pillar 4 risk (a misconfiguration away from plaintext seed handling).
 */

import { randomBytes } from 'crypto';
import { Mnemonic } from 'ethers';

/**
 * Generate a fresh BIP-39 mnemonic (128 bits of entropy → 12 words).
 * Shown to the merchant once during first-time setup and never persisted
 * by the agent.
 */
export function generateSeedPhrase(): string {
  const entropy = randomBytes(16); // 128 bits = 12 words
  const mnemonic = Mnemonic.fromEntropy(entropy);
  return mnemonic.phrase;
}

/**
 * BIP-39 validation: word count, wordlist membership, and checksum.
 * Returns `false` for anything that wouldn't round-trip to a valid seed.
 */
export function validateSeedPhrase(phrase: string): boolean {
  try {
    return Mnemonic.isValidMnemonic(phrase.trim());
  } catch {
    return false;
  }
}
