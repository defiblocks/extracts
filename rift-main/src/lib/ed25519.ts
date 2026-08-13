/**
 * Ed25519 key generation and signing utilities for enclave co-sign.
 */
import { generateKeyPairSync, createPrivateKey, sign } from 'crypto';

/**
 * Generate an Ed25519 keypair.
 * Returns hex-encoded 32-byte public and private keys.
 */
export function generateEd25519Keypair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');

  const pubDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;

  // Ed25519 SPKI: 12-byte prefix + 32-byte key
  const pubHex = pubDer.subarray(pubDer.length - 32).toString('hex');
  // Ed25519 PKCS8: 16-byte prefix + 32-byte key
  const privHex = privDer.subarray(privDer.length - 32).toString('hex');

  return { publicKey: pubHex, privateKey: privHex };
}

/**
 * Sign a message with an Ed25519 private key (raw 32-byte hex).
 * Returns hex-encoded signature.
 */
export function ed25519Sign(message: string, privateKeyHex: string): string {
  // Reconstruct PKCS8 DER from raw 32-byte key
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const rawKey = Buffer.from(privateKeyHex, 'hex');
  const pkcs8Der = Buffer.concat([prefix, rawKey]);

  const privKey = createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
  const sig = sign(null, Buffer.from(message, 'utf8'), privKey);
  return sig.toString('hex');
}
