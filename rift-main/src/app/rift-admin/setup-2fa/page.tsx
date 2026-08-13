'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function AdminSetup2FAPage() {
  const router = useRouter();
  const [step, setStep] = useState<'auth' | 'qr' | 'verify'>('auth');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [qrCodeUrl, setQrCodeUrl] = useState('');
  const [manualKey, setManualKey] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleFetchQr() {
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/rift-admin/auth/2fa-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'generate', username, password, bootstrapToken }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to generate QR');
        return;
      }
      setQrCodeUrl(data.qrCodeUrl);
      setManualKey(data.manualEntryKey);
      setSecret(data.secret);
      setStep('qr');
    } catch {
      setError('Network error');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await fetch('/api/rift-admin/auth/2fa-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', username, password, bootstrapToken, totpCode, secret }),
      });

      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Verification failed');
        return;
      }

      router.push('/rift-admin');
    } catch {
      setError('Network error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-light">
      <div className="w-full max-w-sm bg-white rounded-2xl border border-gray-light p-8 shadow-sm">
        <h1 className="text-xl font-serif font-semibold text-center mb-2 text-black">
          Setup 2FA
        </h1>
        <p className="text-sm text-gray text-center mb-6">
          First-time admin setup. You need the bootstrap token from your environment.
        </p>

        {step === 'auth' && (
          <div className="space-y-4">
            <div>
              <label className="block text-sm text-gray-dark mb-1">Username</label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label className="block text-sm text-gray-dark mb-1">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label className="block text-sm text-gray-dark mb-1">Bootstrap Token</label>
              <input
                type="password"
                value={bootstrapToken}
                onChange={(e) => setBootstrapToken(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
                placeholder="RIFT_ADMIN_BOOTSTRAP_TOKEN value"
              />
            </div>
            {error && <p className="text-error text-sm">{error}</p>}
            <button
              onClick={handleFetchQr}
              disabled={loading || !username || !password || !bootstrapToken}
              className="w-full py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
            >
              {loading ? 'Loading...' : 'Continue'}
            </button>
          </div>
        )}

        {step === 'qr' && (
          <form onSubmit={handleVerify} className="space-y-4">
            <div className="flex justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qrCodeUrl} alt="2FA QR Code" className="w-48 h-48 rounded-lg" />
            </div>
            <div className="text-center">
              <p className="text-xs text-gray mb-1">Manual entry key:</p>
              <code className="text-xs text-gray-dark bg-gray-light px-2 py-1 rounded select-all">
                {manualKey}
              </code>
            </div>
            <div>
              <label className="block text-sm text-gray-dark mb-1">
                Enter code from authenticator
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black text-center tracking-widest focus:outline-none focus:ring-2 focus:ring-primary"
                autoFocus
              />
            </div>
            {error && <p className="text-error text-sm">{error}</p>}
            <button
              type="submit"
              disabled={loading || totpCode.length !== 6}
              className="w-full py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
            >
              {loading ? 'Verifying...' : 'Complete Setup'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
