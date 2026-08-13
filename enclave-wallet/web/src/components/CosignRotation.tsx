import { useState, useEffect } from 'react';
import { KeyRound, AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import * as api from '../api/client';
import { getOrCreateDeviceKeys, signChallenge, signCosignRotationChallenge } from '../lib/device-keys';
import { Button } from './ui/Button';

type Stage = 'idle' | 'sending-otp' | 'awaiting-factors' | 'rotating' | 'done';

/**
 * Emergency co-signer re-pair UI. Used when the merchant's RIFT cosign was
 * regenerated (e.g. after a RIFT password reset) and the enclave's pinned
 * pubkey no longer matches. Requires four factors, verified in the enclave:
 *   - trusted device v2 signature (auto from browser)
 *   - email OTP bound to the new pubkey
 *   - RIFT password + RIFT 2FA code (used server-side to sign rotation intent)
 *   - enclave TOTP code
 *
 * SECURITY: the user MUST visually verify newPubkey matches what's shown on
 * their RIFT dashboard. If RIFT is compromised, it could silently propose an
 * attacker's pubkey. Displaying the full hex is the user's phishing defense.
 */
export function CosignRotation() {
  const [needed, setNeeded] = useState<boolean | null>(null); // null = still checking
  const [stage, setStage] = useState<Stage>('idle');
  const [error, setError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [newPubkey, setNewPubkey] = useState<string | null>(null);

  const [emailOtp, setEmailOtp] = useState('');
  const [riftPassword, setRiftPassword] = useState('');
  const [riftTotp, setRiftTotp] = useState('');
  const [enclaveTotp, setEnclaveTotp] = useState('');

  // Poll agent's /status for mismatch detection. Hidden entirely when the
  // RIFT pubkey matches what's pinned in the enclave. Re-check periodically
  // so the panel appears after a RIFT password reset without a full reload.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const s = await api.getStatus();
        if (!cancelled) setNeeded(!!s.cosignRotationNeeded);
      } catch {
        if (!cancelled) setNeeded(false);
      }
    };
    check();
    const interval = setInterval(check, 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  async function handleStart() {
    setError(null);
    setStage('sending-otp');
    try {
      const devicePubkey = await getOrCreateDeviceKeys();
      const challenge = await api.getDeviceChallenge(devicePubkey, 'cosign_rotation_request');
      const sig = await signChallenge(devicePubkey, challenge.nonce, challenge.expiresAt);
      const res = await api.requestCosignRotation({
        devicePubkey,
        deviceNonce: challenge.nonce,
        deviceExpiresAt: challenge.expiresAt,
        deviceSignature: sig,
      });
      setRequestId(res.requestId);
      setNewPubkey(res.newPubkey);
      setStage('awaiting-factors');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start re-pair');
      setStage('idle');
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!requestId || !newPubkey) return;
    setError(null);
    setStage('rotating');
    try {
      const devicePubkey = await getOrCreateDeviceKeys();
      const challenge = await api.getDeviceChallenge(devicePubkey, 'cosign_rotation');
      const sig = await signCosignRotationChallenge(
        devicePubkey, challenge.nonce, challenge.expiresAt, newPubkey, requestId,
      );
      await api.rotateCosign({
        requestId,
        emailOtp,
        riftPassword,
        riftTotpCode: riftTotp,
        enclaveTotpCode: enclaveTotp,
        devicePubkey,
        deviceNonce: challenge.nonce,
        deviceExpiresAt: challenge.expiresAt,
        deviceSignature: sig,
      });
      setStage('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Rotation failed');
      setStage('awaiting-factors');
    }
  }

  function reset() {
    setStage('idle');
    setRequestId(null);
    setNewPubkey(null);
    setEmailOtp('');
    setRiftPassword('');
    setRiftTotp('');
    setEnclaveTotp('');
    setError(null);
  }

  // Render pubkey in 8-char groups for easier visual comparison
  const formattedPubkey = newPubkey
    ? newPubkey.match(/.{1,8}/g)?.join(' ') ?? newPubkey
    : '';

  // Hide entirely when rotation isn't needed. Also hidden while still checking
  // (null) to avoid a flash. Keep rendering during an in-progress flow even if
  // the server starts reporting not-needed mid-rotation (shouldn't happen,
  // but belt-and-suspenders against a stale poll racing with the rotation).
  const inProgress = stage !== 'idle';
  if (needed === false && !inProgress) return null;
  if (needed === null) return null;

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <div className="flex items-start gap-3 mb-3">
        <KeyRound className="h-5 w-5 text-black mt-0.5" />
        <div className="flex-1">
          <h3 className="text-sm font-semibold text-black">Re-pair Co-signer</h3>
          <p className="text-xs text-gray mt-1">
            Only needed if your RIFT co-signer keypair was regenerated
            (e.g. after a RIFT password reset). Requires four factors:
            your trusted device, email OTP, RIFT password + 2FA code,
            and DeFi Tracker authenticator code.
          </p>
        </div>
      </div>

      {stage === 'idle' && (
        <>
          {error && (
            <div className="flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-900 mb-3">
              <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <Button variant="primary" size="sm" onClick={handleStart}>
            Start re-pair
          </Button>
        </>
      )}

      {stage === 'sending-otp' && (
        <p className="text-sm text-gray">Sending verification email…</p>
      )}

      {stage === 'awaiting-factors' && newPubkey && (
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900">
            <ShieldAlert className="h-4 w-4 mt-0.5 flex-shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold">
                Verify this matches the co-signer public key shown on your RIFT dashboard.
              </p>
              <p>
                If the value below differs from what RIFT shows, STOP —
                do not continue. You may be under attack.
              </p>
              <code className="block mt-1 font-mono text-[11px] leading-relaxed text-amber-950 break-all select-all">
                {formattedPubkey}
              </code>
            </div>
          </div>
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-900">
            A verification code has been sent to your registered email. Enter all four factors below.
          </div>
          {error && (
            <div className="flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-900">
              <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <label className="block">
            <span className="text-xs font-medium text-gray-dark">Email OTP</span>
            <input
              type="text" inputMode="numeric" maxLength={6} required autoComplete="one-time-code"
              value={emailOtp} onChange={e => setEmailOtp(e.target.value.replace(/\D/g, ''))}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-300 rounded-lg" placeholder="000000"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-gray-dark">RIFT password</span>
            <input
              type="password" required autoComplete="current-password"
              value={riftPassword} onChange={e => setRiftPassword(e.target.value)}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-300 rounded-lg"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-gray-dark">RIFT 2FA code</span>
            <input
              type="text" inputMode="numeric" maxLength={6} required
              value={riftTotp} onChange={e => setRiftTotp(e.target.value.replace(/\D/g, ''))}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-300 rounded-lg" placeholder="000000"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium text-gray-dark">DeFi Tracker authenticator code</span>
            <input
              type="text" inputMode="numeric" maxLength={6} required
              value={enclaveTotp} onChange={e => setEnclaveTotp(e.target.value.replace(/\D/g, ''))}
              className="mt-1 w-full px-3 py-2 text-sm border border-gray-300 rounded-lg" placeholder="000000"
            />
          </label>
          <div className="flex gap-2 pt-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!emailOtp || !riftPassword || !riftTotp || !enclaveTotp}
            >
              Re-pair
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={reset}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {stage === 'rotating' && (
        <p className="text-sm text-gray">Rotating co-signer key — verifying factors in the enclave…</p>
      )}

      {stage === 'done' && (
        <div className="flex items-start gap-2 p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-900">
          <CheckCircle2 className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <span>Co-signer re-paired successfully. Cosign operations will now work with the new key.</span>
        </div>
      )}
    </div>
  );
}
