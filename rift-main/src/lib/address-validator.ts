/**
 * Network-forced address validation for customer-provided refund addresses.
 *
 * The refund address MUST match the invoice's network family, and we validate
 * the checksum so a typo can't silently send a refund into the void:
 *   - EVM (ETHEREUM/POLYGON): EIP-55 checksum via ethers.getAddress. Returns the
 *     checksummed form. An EVM address works on any EVM chain, so ETHEREUM and
 *     POLYGON share the 0x format.
 *   - TRON: base58check — decode, verify the 0x41 prefix and the trailing
 *     double-SHA256 checksum.
 *
 * Forcing the network is what eliminates the cross-network refund hazard: a
 * payment can only ever land on the deposit address's own network family
 * (you can't send EVM funds to a T-address or vice-versa), so a refund address
 * pinned to the invoice network is always able to receive the refund.
 */
import { getAddress } from 'ethers';
import { base58 } from '@scure/base';
import { createHash } from 'crypto';

export type RefundNetwork = 'ETHEREUM' | 'POLYGON' | 'TRON';

export interface AddressValidationResult {
  valid: boolean;
  /** Canonical form to store (EIP-55 checksummed for EVM; unchanged for TRON). */
  normalized?: string;
  error?: string;
}

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

/** TRON base58check: T-prefix, 25 bytes (0x41 + 20 addr + 4 checksum). */
function validateTronAddress(address: string): AddressValidationResult {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) {
    return { valid: false, error: 'Enter a valid TRON address (starts with T)' };
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(base58.decode(address));
  } catch {
    return { valid: false, error: 'Invalid TRON address encoding' };
  }
  if (decoded.length !== 25 || decoded[0] !== 0x41) {
    return { valid: false, error: 'Invalid TRON address' };
  }
  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21, 25);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!checksum.equals(expected)) {
    return { valid: false, error: 'TRON address checksum failed — double-check for typos' };
  }
  return { valid: true, normalized: address };
}

/**
 * Validate + normalize a refund address for `network`. The network is forced:
 * an EVM address is rejected for TRON and vice-versa.
 */
export function validateAndNormalizeAddress(
  address: string,
  network: RefundNetwork | string,
): AddressValidationResult {
  const addr = (address ?? '').trim();
  if (!addr) return { valid: false, error: 'A refund address is required' };
  const n = String(network).toUpperCase();

  if (n === 'ETHEREUM' || n === 'POLYGON') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      return { valid: false, error: 'Enter a valid address (0x followed by 40 hex characters)' };
    }
    try {
      // getAddress verifies the EIP-55 checksum when the input is mixed-case,
      // and returns the checksummed canonical form.
      return { valid: true, normalized: getAddress(addr) };
    } catch {
      return { valid: false, error: 'Address checksum failed — double-check for typos' };
    }
  }
  if (n === 'TRON') {
    return validateTronAddress(addr);
  }
  return { valid: false, error: `Unsupported network: ${network}` };
}
