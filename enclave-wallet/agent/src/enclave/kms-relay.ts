/**
 * KMS Decrypt relay handler for enclave seed import.
 *
 * The agent calls KMS Decrypt WITH the Recipient parameter (attestation document).
 * KMS verifies PCR0, then returns CiphertextForRecipient — the data key encrypted
 * under the enclave's RSA public key. The agent NEVER sees the plaintext data key.
 */
import type { KmsRelayHandler, KmsRelayRequest, KmsRelayResponse } from './vsock-client';
import { getAwsRegion } from '../config/store';

export function createKmsRelayHandler(): KmsRelayHandler {
  return async (req: KmsRelayRequest): Promise<KmsRelayResponse> => {
    try {
      const { KMSClient, DecryptCommand } = await import('@aws-sdk/client-kms');
      const client = new KMSClient({ region: getAwsRegion() });

      const encryptedDataKey = Buffer.from(req.encrypted_data_key, 'hex');
      const attestationDoc = Buffer.from(req.attestation_document, 'base64');

      // KMS Decrypt with Recipient — agent never sees plaintext.
      // KMS returns CiphertextForRecipient (CMS EnvelopedData wrapping the data key
      // encrypted under the enclave's RSA public key from the attestation document).
      const command = new DecryptCommand({
        CiphertextBlob: encryptedDataKey,
        KeyId: req.key_arn,
        Recipient: {
          KeyEncryptionAlgorithm: 'RSAES_OAEP_SHA_256',
          AttestationDocument: attestationDoc,
        },
      });

      const result = await client.send(command);

      if (!result.CiphertextForRecipient || result.CiphertextForRecipient.length === 0) {
        return { error: 'KMS did not return CiphertextForRecipient — Recipient parameter may not be supported' };
      }

      const ciphertextForRecipient = Buffer.from(result.CiphertextForRecipient);
      console.log(`[KMS relay] CiphertextForRecipient received (${ciphertextForRecipient.length} bytes) — agent cannot read it`);

      return {
        ciphertext_for_recipient: ciphertextForRecipient.toString('base64'),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[KMS relay] Decrypt failed:', message);
      return {
        error: `KMS Decrypt failed: ${message}`,
      };
    }
  };
}
