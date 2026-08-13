'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

type LoginStep = 'credentials' | '2fa' | 'bootstrap';

export default function AdminLoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<LoginStep>('credentials');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleCredentials(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await fetch('/api/rift-admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      const data = await res.json();

      if (res.status === 429) {
        setError('Too many attempts. Please try again later.');
        return;
      }

      if (!res.ok) {
        setError(data.error || 'Login failed');
        return;
      }

      if (data.requires2FA) {
        setStep('2fa');
      } else if (data.requiresBootstrap) {
        router.push('/rift-admin/setup-2fa');
      } else if (data.success) {
        router.push('/rift-admin');
      }
    } catch {
      setError('Network error');
    } finally {
      setLoading(false);
    }
  }

  async function handleTotp(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await fetch('/api/rift-admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, totpCode }),
      });

      const data = await res.json();

      if (res.status === 429) {
        setError('Too many attempts. Please try again later.');
        return;
      }

      if (!res.ok) {
        setError(data.error || 'Invalid code');
        return;
      }

      if (data.success) {
        router.push('/rift-admin');
      }
    } catch {
      setError('Network error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-light">
      <div className="w-full max-w-sm bg-white rounded-2xl border border-gray-light p-8 shadow-sm">
        <h1 className="text-xl font-serif font-semibold text-center mb-6 text-black">
          RIFT Admin
        </h1>

        {step === 'credentials' && (
          <form onSubmit={handleCredentials} className="space-y-4">
            <div>
              <label className="block text-sm text-gray-dark mb-1">Username</label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
                autoComplete="username"
                required
              />
            </div>
            <div>
              <label className="block text-sm text-gray-dark mb-1">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
                autoComplete="current-password"
                required
              />
            </div>
            {error && <p className="text-error text-sm">{error}</p>}
            <button
              type="submit"
              disabled={loading}
              className="w-full py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        )}

        {step === '2fa' && (
          <form onSubmit={handleTotp} className="space-y-4">
            <p className="text-sm text-gray text-center">
              Enter the 6-digit code from your authenticator app.
            </p>
            <div>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black text-center tracking-widest focus:outline-none focus:ring-2 focus:ring-primary"
                autoFocus
                required
              />
            </div>
            {error && <p className="text-error text-sm">{error}</p>}
            <button
              type="submit"
              disabled={loading || totpCode.length !== 6}
              className="w-full py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
            >
              {loading ? 'Verifying...' : 'Verify'}
            </button>
            <button
              type="button"
              onClick={() => {
                setStep('credentials');
                setTotpCode('');
                setError('');
              }}
              className="w-full py-2 text-gray text-sm hover:text-gray-dark transition-colors"
            >
              Back
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
