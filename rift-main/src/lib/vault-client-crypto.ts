/**
 * Browser-side vault cryptography using WebCrypto API.
 *
 * RSA-2048 keypair generation and private key encryption happen entirely
 * in the browser — the server NEVER sees the plaintext private key.
 *
 * PBKDF2 parameters MUST match the Node.js server (src/lib/vault.ts):
 *   algorithm: SHA-256, iterations: 100,000, keyLength: 32 bytes
 *
 * AES-256-GCM is used to encrypt the private key PEM with the derived key.
 * WebCrypto appends the auth tag to the ciphertext; we split them for the
 * API contract (separate encryptedData + authTag fields).
 */

/**
 * Generate an RSA-2048-OAEP keypair and export as PEM strings.
 */
export async function generateVaultKeyPair(): Promise<{
  publicKeyPem: string;
  privateKeyPem: string;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true, // extractable
    ['encrypt', 'decrypt']
  );

  const [publicKeyDer, privateKeyDer] = await Promise.all([
    crypto.subtle.exportKey('spki', keyPair.publicKey),
    crypto.subtle.exportKey('pkcs8', keyPair.privateKey),
  ]);

  return {
    publicKeyPem: derToPem(publicKeyDer, 'PUBLIC KEY'),
    privateKeyPem: derToPem(privateKeyDer, 'PRIVATE KEY'),
  };
}

/**
 * Derive a vault key from password + salt using PBKDF2.
 * Must match Node.js: pbkdf2Sync(password, salt, 100000, 32, 'sha256')
 */
export async function deriveVaultKeyBrowser(
  password: string,
  salt: Uint8Array
): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt.buffer as ArrayBuffer,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
}

/**
 * Encrypt a private key PEM with an AES-256-GCM key.
 * Returns base64-encoded fields for the API.
 */
export async function encryptPrivateKeyBrowser(
  privateKeyPem: string,
  vaultKey: CryptoKey
): Promise<{
  encrypted: string; // base64
  iv: string; // base64
  authTag: string; // base64
}> {
  const enc = new TextEncoder();
  const plaintext = enc.encode(JSON.stringify({ pem: privateKeyPem }));

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertextWithTag = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: 128 },
    vaultKey,
    plaintext
  );

  // WebCrypto appends the 16-byte auth tag to the ciphertext
  const combined = new Uint8Array(ciphertextWithTag);
  const ciphertext = combined.slice(0, combined.length - 16);
  const authTag = combined.slice(combined.length - 16);

  return {
    encrypted: uint8ToBase64(ciphertext),
    iv: uint8ToBase64(iv),
    authTag: uint8ToBase64(authTag),
  };
}

/**
 * Generate a random 32-byte salt.
 */
export function generateSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function derToPem(der: ArrayBuffer, label: string): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

function uint8ToBase64(arr: Uint8Array): string {
  return btoa(String.fromCharCode(...arr));
}
