import { HDNodeWallet } from 'ethers';
import { createHash } from 'crypto';

// Base58Check alphabet and encoding for TRON addresses
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(buffer: Buffer): string {
  const ZERO = BigInt(0);
  const FIFTY_EIGHT = BigInt(58);
  let num = BigInt('0x' + buffer.toString('hex'));
  let result = '';
  while (num > ZERO) {
    const remainder = num % FIFTY_EIGHT;
    num = num / FIFTY_EIGHT;
    result = BASE58_ALPHABET[Number(remainder)] + result;
  }
  // Preserve leading zeros
  for (const byte of buffer) {
    if (byte === 0) result = '1' + result;
    else break;
  }
  return result;
}

function base58CheckEncode(payload: Buffer): string {
  const checksum = createHash('sha256').update(
    createHash('sha256').update(payload).digest()
  ).digest().subarray(0, 4);
  return base58Encode(Buffer.concat([payload, checksum]));
}

/**
 * Convert a raw 20-byte address (from public key) to TRON Base58Check address.
 * TRON prefix: 0x41 → address starts with 'T'.
 */
function toTronAddress(addressBytes: Buffer): string {
  const payload = Buffer.concat([Buffer.from([0x41]), addressBytes]);
  return base58CheckEncode(payload);
}

/**
 * Derive a TRON address from an EVM-derived public key.
 * TRON uses the same secp256k1 curve as Ethereum but with:
 *   - Different BIP44 path: m/44'/195'/0' (registered TRON coin type)
 *   - Different address encoding: 0x41 prefix + Base58Check (not 0x-prefixed hex)
 *
 * Since ethers.js HD derivation produces secp256k1 keys regardless of the BIP44 path,
 * we can use an EVM xpub (derived at m/44'/195'/0') and convert the resulting
 * public key → keccak256 → last 20 bytes → TRON Base58Check.
 */
export function deriveAddressFromTronXpub(xpub: string, index: number): string {
  try {
    const node = HDNodeWallet.fromExtendedKey(xpub);
    const derivedNode = node.derivePath(`0/${index}`);

    // ethers' HDNodeWallet computes the address from the key correctly via
    // keccak256(uncompressed pubkey) and surfaces it on `derivedNode.address`.
    // For TRON, we take the same last-20-bytes-of-keccak256 result and re-encode.
    // ethers .address is already `0x` + last 20 bytes of keccak256(uncompressed pubkey).
    const evmAddress = derivedNode.address;
    const addressBytes = Buffer.from(evmAddress.slice(2), 'hex');
    return toTronAddress(addressBytes);
  } catch (error) {
    console.error('Failed to derive TRON address:', error);
    throw new Error('Invalid TRON extended public key');
  }
}

/**
 * Validate a TRON xpub by attempting to derive an address.
 */
export function validateTronXpub(xpub: string): { valid: boolean; error?: string } {
  const validPrefixes = ['xpub', 'zpub', 'tpub', 'vpub', 'upub', 'ypub'];
  const hasValidPrefix = validPrefixes.some((prefix) => xpub.startsWith(prefix));
  if (!hasValidPrefix) {
    return { valid: false, error: 'Invalid prefix. Expected xpub, zpub, tpub, etc.' };
  }
  if (xpub.length < 100 || xpub.length > 120) {
    return { valid: false, error: 'Invalid length for extended public key' };
  }
  try {
    const addr = deriveAddressFromTronXpub(xpub, 0);
    if (!addr.startsWith('T')) {
      return { valid: false, error: 'Derived address does not start with T' };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: 'Could not parse extended public key for TRON' };
  }
}

/**
 * Derive the EVM gas wallet address from an extended public key.
 * Gas wallet is at path 1/0 (internal chain, index 0) relative to the account xpub.
 */
export function deriveGasAddressFromXpub(xpub: string): string {
  const node = HDNodeWallet.fromExtendedKey(xpub);
  const gasNode = node.derivePath('1/0');
  return gasNode.address;
}

/**
 * Derive the TRON gas wallet address from a TRON extended public key.
 * Gas wallet is at path 1/0 (internal chain, index 0) relative to the account xpub.
 */
export function deriveTronGasAddressFromXpub(xpub: string): string {
  const node = HDNodeWallet.fromExtendedKey(xpub);
  const gasNode = node.derivePath('1/0');
  const addressBytes = Buffer.from(gasNode.address.slice(2), 'hex');
  return toTronAddress(addressBytes);
}

/**
 * Derive an Ethereum address from an extended public key.
 *
 * Uses standard BIP44 derivation path for Ethereum: m/44'/60'/0'/0/index
 * Since we have the xpub at account level, we derive: /0/index (external chain + index)
 */
export function deriveAddressFromXpub(xpub: string, index: number): string {
  try {
    // Create HD node from xpub
    const node = HDNodeWallet.fromExtendedKey(xpub);

    // Derive address at the given index
    // The path is relative to the xpub level
    // Standard xpub is at m/44'/60'/0', so we derive /0/index for receiving addresses
    const derivedNode = node.derivePath(`0/${index}`);

    return derivedNode.address;
  } catch (error) {
    console.error('Failed to derive address:', error);
    throw new Error('Invalid extended public key');
  }
}

/**
 * Validate an extended public key format.
 */
export function validateXpub(xpub: string): { valid: boolean; error?: string } {
  // Check basic format
  const validPrefixes = ['xpub', 'zpub', 'tpub', 'vpub', 'upub', 'ypub'];
  const hasValidPrefix = validPrefixes.some((prefix) => xpub.startsWith(prefix));

  if (!hasValidPrefix) {
    return { valid: false, error: 'Invalid prefix. Expected xpub, zpub, tpub, etc.' };
  }

  if (xpub.length < 100 || xpub.length > 120) {
    return { valid: false, error: 'Invalid length for extended public key' };
  }

  // Try to parse and derive an address to validate it's actually usable
  try {
    deriveAddressFromXpub(xpub, 0);
    return { valid: true };
  } catch {
    return { valid: false, error: 'Could not parse extended public key' };
  }
}

/**
 * Get the next available address index for a wallet.
 */
export function getNextAddressIndex(currentIndex: number): number {
  return currentIndex + 1;
}
