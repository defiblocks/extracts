// PARITY: Ensure worker webhook implementation matches app-side webhook.
// node:test + node:assert — no Jest/Vitest dependency needed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateSignature, isPrivateIp, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER, WEBHOOK_TIMEOUT_MS, WEBHOOK_AUDIT_ACTIONS } from './webhook.js';

// App-side exports are added in a separate edit to src/services/webhook.ts
// For now, test the worker implementation independently
describe('worker webhook', () => {
  it('generateSignature produces consistent HMAC-SHA256', () => {
    const payload = JSON.stringify({ event: 'invoice.paid', invoiceId: 'test-123' });
    const secret = 'test-secret';
    const sig1 = generateSignature(payload, secret);
    const sig2 = generateSignature(payload, secret);
    assert.equal(sig1, sig2);
    assert.equal(sig1.length, 64); // SHA-256 hex = 64 chars
  });

  it('isPrivateIp blocks private IPs', () => {
    const privateIps = ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '::1', '0.0.0.0'];
    for (const ip of privateIps) {
      assert.equal(isPrivateIp(ip), true, `expected ${ip} to be private`);
    }
  });

  it('isPrivateIp allows public IPs', () => {
    const publicIps = ['8.8.8.8', '1.1.1.1', '2607:f8b0::1'];
    for (const ip of publicIps) {
      assert.equal(isPrivateIp(ip), false, `expected ${ip} to be public`);
    }
  });

  it('constants have expected values', () => {
    assert.equal(WEBHOOK_SIGNATURE_HEADER, 'X-RIFT-Signature');
    assert.equal(WEBHOOK_TIMESTAMP_HEADER, 'X-RIFT-Timestamp');
    assert.equal(WEBHOOK_TIMEOUT_MS, 10000);
    assert.equal(WEBHOOK_AUDIT_ACTIONS.sent, 'webhook.sent');
    assert.equal(WEBHOOK_AUDIT_ACTIONS.failed, 'webhook.failed');
    assert.equal(WEBHOOK_AUDIT_ACTIONS.error, 'webhook.error');
    assert.equal(WEBHOOK_AUDIT_ACTIONS.blocked, 'webhook.blocked');
  });
});
