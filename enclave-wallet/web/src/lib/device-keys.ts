/**
 * Browser Ed25519 device key management (Pillar 8 — Trusted Devices).
 *
 * Each browser generates a non-extractable Ed25519 keypair stored in IndexedDB.
 * The private key never leaves the browser. The public key becomes the device identity.
 * Login uses challenge-response: server sends nonce, browser signs, enclave verifies.
 */

const DB_NAME = 'rift-device-keys';
const DB_VERSION = 1;
const STORE_NAME = 'keys';
const KEY_ID = 'device-keypair';

/** Hex-encoded public key (cached after first load) */
let cachedPubkeyHex: string | null = null;

/** Open the IndexedDB database */
function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('Failed to open device key database'));
  });
}

/** Store a value in IndexedDB */
function dbPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error('Failed to store device key'));
  });
}

/** Get a value from IndexedDB */
function dbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(new Error('Failed to read device key'));
  });
}

/** Convert ArrayBuffer to hex string */
function bufToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}


/**
 * Check if the browser supports Ed25519 via Web Crypto API.
 * Required: Chrome 113+, Firefox 130+, Safari 17+.
 */
export async function isDeviceKeySupported(): Promise<boolean> {
  try {
    const testKey = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    // If we got here, Ed25519 is supported — clean up the test key
    void testKey;
    return true;
  } catch {
    return false;
  }
}

/**
 * Get or create the device Ed25519 keypair.
 * Private key is non-extractable — stored in IndexedDB, can sign but never be exported.
 * Returns the hex-encoded public key.
 */
export async function getOrCreateDeviceKeys(): Promise<string> {
  if (cachedPubkeyHex) return cachedPubkeyHex;

  const db = await openDB();

  // Try to load existing keypair
  const existing = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (existing?.publicKey && existing?.privateKey) {
    const rawPub = await crypto.subtle.exportKey('raw', existing.publicKey);
    cachedPubkeyHex = bufToHex(rawPub);
    return cachedPubkeyHex;
  }

  // Generate new Ed25519 keypair
  // privateKey: non-extractable (can sign, can't export)
  // publicKey: extractable (need to send hex to server)
  const keyPair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']) as CryptoKeyPair;

  // Store in IndexedDB
  await dbPut(db, KEY_ID, keyPair);

  // Export public key as hex
  const rawPub = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  cachedPubkeyHex = bufToHex(rawPub);
  return cachedPubkeyHex;
}

/**
 * Sign a challenge for device verification.
 * Canonical format: "defi-tracker-device-auth\n{pubkey}\n{nonce}\n{expiresAt}\n"
 * Returns hex-encoded Ed25519 signature.
 */
export async function signChallenge(
  pubkeyHex: string,
  nonce: string,
  expiresAt: number,
): Promise<string> {
  const db = await openDB();
  const keyPair = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (!keyPair?.privateKey) {
    throw new Error('Device key not found — clear browser data may have removed it');
  }

  // Build canonical challenge bytes
  const canonical = `defi-tracker-device-auth\n${pubkeyHex}\n${nonce}\n${expiresAt}\n`;
  const data = new TextEncoder().encode(canonical);

  // Sign with non-extractable private key
  const signature = await crypto.subtle.sign('Ed25519', keyPair.privateKey, data);
  return bufToHex(signature);
}

/**
 * Sign a v2 action-bound challenge for password reset.
 * Format: defi-tracker-device-auth-v2\npassword_reset\n{pubkey}\n{nonce}\n{expiresAt}
 */
export async function signPasswordResetChallenge(
  pubkeyHex: string,
  nonce: string,
  expiresAt: number,
): Promise<string> {
  const db = await openDB();
  const keyPair = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (!keyPair?.privateKey) {
    throw new Error('Device key not found');
  }
  const canonical = `defi-tracker-device-auth-v2\npassword_reset\n${pubkeyHex}\n${nonce}\n${expiresAt}`;
  const data = new TextEncoder().encode(canonical);
  const signature = await crypto.subtle.sign('Ed25519', keyPair.privateKey, data);
  return bufToHex(signature);
}

/**
 * Sign a v2 action-bound challenge for direct beneficiary removal.
 * Must match the enclave's `handle_remove_beneficiary_direct`
 * canonical format exactly:
 *   defi-tracker-device-auth-v2\nremove_fiat_beneficiary\n{id}\n{device_pubkey}\n{device_nonce}\n{device_expires_at}
 */
export async function signRemoveBeneficiaryChallenge(
  pubkeyHex: string,
  nonce: string,
  deviceExpiresAt: number,
  beneficiaryId: string,
): Promise<string> {
  const db = await openDB();
  const keyPair = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (!keyPair?.privateKey) {
    throw new Error('Device key not found');
  }
  const canonical = `defi-tracker-device-auth-v2\nremove_fiat_beneficiary\n${beneficiaryId}\n${pubkeyHex}\n${nonce}\n${deviceExpiresAt}`;
  const data = new TextEncoder().encode(canonical);
  const signature = await crypto.subtle.sign('Ed25519', keyPair.privateKey, data);
  return bufToHex(signature);
}

/**
 * Sign a v2 action-bound challenge for cosign pubkey rotation.
 * Must match enclave's handle_rotate_rift_pubkey canonical format exactly:
 *   defi-tracker-device-auth-v2\nrotate_rift_pubkey\n{new_pubkey}\n{request_id}\n{device_pubkey}\n{device_nonce}\n{device_expires_at}
 */
export async function signCosignRotationChallenge(
  pubkeyHex: string,
  nonce: string,
  deviceExpiresAt: number,
  newPubkey: string,
  requestId: string,
): Promise<string> {
  const db = await openDB();
  const keyPair = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (!keyPair?.privateKey) {
    throw new Error('Device key not found');
  }
  const canonical = `defi-tracker-device-auth-v2\nrotate_rift_pubkey\n${newPubkey}\n${requestId}\n${pubkeyHex}\n${nonce}\n${deviceExpiresAt}`;
  const data = new TextEncoder().encode(canonical);
  const signature = await crypto.subtle.sign('Ed25519', keyPair.privateKey, data);
  return bufToHex(signature);
}

/**
 * Sign a v2 action-bound challenge for TOTP reprovision.
 * Format: defi-tracker-device-auth-v2\n{action}\n{requestId}\n{approvalId}\n{pubkey}\n{nonce}\n{deviceExpiresAt}
 */
export async function signReprovisionChallenge(
  pubkeyHex: string,
  nonce: string,
  deviceExpiresAt: number,
  requestId: string,
  approvalId: string,
): Promise<string> {
  const db = await openDB();
  const keyPair = await dbGet<CryptoKeyPair>(db, KEY_ID);
  if (!keyPair?.privateKey) {
    throw new Error('Device key not found');
  }
  const canonical = `defi-tracker-device-auth-v2\ntotp_reprovision\n${requestId}\n${approvalId}\n${pubkeyHex}\n${nonce}\n${deviceExpiresAt}`;
  const data = new TextEncoder().encode(canonical);
  const signature = await crypto.subtle.sign('Ed25519', keyPair.privateKey, data);
  return bufToHex(signature);
}

/**
 * Get the cached public key hex (returns null if not loaded yet).
 */
export function getCachedPubkeyHex(): string | null {
  return cachedPubkeyHex;
}

/**
 * Clear the device keys (for testing or device rotation).
 */
export async function clearDeviceKeys(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(KEY_ID);
    tx.oncomplete = () => { cachedPubkeyHex = null; resolve(); };
    tx.onerror = () => reject(new Error('Failed to clear device key'));
  });
}
