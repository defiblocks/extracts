'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import Image from 'next/image';

type View = 'totp' | 'recovery-email' | 'recovery-code' | 're-setup';

export default function TwoFactorPage() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [view, setView] = useState<View>('totp');
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');

  // Re-setup state
  const [setupData, setSetupData] = useState<{ qrCodeUrl: string; manualEntryKey: string; secret: string } | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [showManualEntry, setShowManualEntry] = useState(false);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.replace('/login');
    } else if (status === 'authenticated' && !session?.user?.twoFactorPending) {
      router.replace('/dashboard');
    }
  }, [status, session, router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    try {
      const response = await fetch('/api/auth/verify-2fa-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, password: password || undefined }),
      });
      const data = await response.json();
      if (!response.ok) {
        // TOTP was reset via recovery — redirect to inline re-setup.
        if (data.code === 'TOTP_RESET_REQUIRED') {
          loadReSetup();
          return;
        }
        // Server says this account's 2FA is password-protected — reveal the password field.
        if (data.code === 'PASSWORD_REQUIRED' || data.requiresPassword) {
          setNeedsPassword(true);
          setError(data.error || 'Please enter your password to continue');
          setIsLoading(false);
          return;
        }
        setError(data.error || 'Invalid code');
        setIsLoading(false);
        return;
      }
      router.replace('/dashboard');
      router.refresh();
    } catch {
      setError('Something went wrong. Please try again.');
      setIsLoading(false);
    }
  };

  const handleRecoveryRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/two-factor/recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request', email: recoveryEmail }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to send recovery code');
      } else {
        setSuccess(data.message);
        setView('recovery-code');
      }
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRecoveryVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/two-factor/recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', email: recoveryEmail, code: recoveryCode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Verification failed');
        setIsLoading(false);
        return;
      }
      // Email-only recovery: TOTP disabled immediately
      setSuccess('Two-factor authentication disabled. Setting up new authenticator...');
      loadReSetup();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const loadReSetup = async () => {
    setError('');
    setSuccess('');
    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/two-factor/re-setup');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setSetupData(data);
      setView('re-setup');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start TOTP setup');
      setView('totp');
    } finally {
      setIsLoading(false);
    }
  };

  const handleReSetupVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData) return;
    setError('');
    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/two-factor/re-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: setupData.secret, code: setupCode, password: setupPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Invalid code');
        setIsLoading(false);
        return;
      }
      // JWT updated with twoFactorPending: false — go to dashboard
      router.replace('/dashboard');
      router.refresh();
    } catch {
      setError('Something went wrong.');
      setIsLoading(false);
    }
  };

  if (status === 'loading' || status === 'unauthenticated' || (status === 'authenticated' && !session?.user?.twoFactorPending)) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="w-full max-w-md mx-auto">
      <div className="bg-white rounded-2xl border border-gray-light p-8">
        {view === 'totp' && (
          <>
            <h1 className="text-2xl font-serif font-semibold text-black mb-2">
              Two-Factor Authentication
            </h1>
            <p className="text-sm text-gray mb-6">
              Enter the 6-digit code from your authenticator app to continue.
            </p>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="code" className="block text-sm font-medium text-gray-dark mb-1">
                  Authentication Code
                </label>
                <Input
                  id="code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  placeholder="000000"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                  maxLength={6}
                />
              </div>
              {needsPassword && (
                <Input
                  label="Password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Your account password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
              {error && <p className="text-sm text-red-600">{error}</p>}
              <Button
                type="submit"
                variant="primary"
                className="w-full"
                isLoading={isLoading}
                disabled={code.length !== 6 || (needsPassword && !password)}
              >
                Verify
              </Button>
            </form>
            <button
              type="button"
              className="mt-4 text-sm text-primary-dark hover:underline"
              onClick={() => { setView('recovery-email'); setError(''); setCode(''); }}
            >
              Lost access to your authenticator?
            </button>
          </>
        )}

        {view === 'recovery-email' && (
          <>
            <h1 className="text-2xl font-serif font-semibold text-black mb-2">Recover Account Access</h1>
            <p className="text-sm text-gray mb-6">
              Enter your account email. A verification code will be sent to reset your authenticator.
            </p>
            <form onSubmit={handleRecoveryRequest} className="space-y-4">
              <Input id="recovery-email" type="email" autoFocus placeholder="your@email.com"
                value={recoveryEmail} onChange={(e) => setRecoveryEmail(e.target.value)} />
              {error && <p className="text-sm text-red-600">{error}</p>}
              {success && <p className="text-sm text-green-600">{success}</p>}
              <Button type="submit" variant="primary" className="w-full" isLoading={isLoading}
                disabled={!recoveryEmail.includes('@')}>
                Send Recovery Code
              </Button>
            </form>
            <button type="button" className="mt-4 text-sm text-primary-dark hover:underline"
              onClick={() => { setView('totp'); setError(''); setSuccess(''); }}>
              Back to authenticator code
            </button>
          </>
        )}

        {view === 'recovery-code' && (
          <>
            <h1 className="text-2xl font-serif font-semibold text-black mb-2">Enter Recovery Code</h1>
            <p className="text-sm text-gray mb-6">
              We sent a 6-digit code to <strong>{recoveryEmail}</strong>.
            </p>
            <form onSubmit={handleRecoveryVerify} className="space-y-4">
              <Input id="recovery-code" type="text" inputMode="numeric" autoFocus placeholder="000000"
                value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value.replace(/\D/g, ''))} maxLength={6} />
              {error && <p className="text-sm text-red-600">{error}</p>}
              <Button type="submit" variant="primary" className="w-full" isLoading={isLoading}
                disabled={recoveryCode.length !== 6}>
                Verify
              </Button>
            </form>
            <button type="button" className="mt-4 text-sm text-primary-dark hover:underline"
              onClick={() => { setView('recovery-email'); setRecoveryCode(''); setError(''); }}>
              Didn&apos;t receive the code? Try again
            </button>
          </>
        )}

        {view === 're-setup' && setupData && (
          <>
            <h1 className="text-2xl font-serif font-semibold text-black mb-2">Set Up New Authenticator</h1>
            <p className="text-sm text-gray mb-4">
              Your old authenticator has been reset. Scan the QR code below with your authenticator app.
            </p>
            <div className="flex justify-center mb-4">
              <div className="p-3 bg-white border border-gray-light rounded-lg">
                <Image src={setupData.qrCodeUrl} alt="2FA QR Code" width={180} height={180} className="w-44 h-44" />
              </div>
            </div>
            <div className="text-center mb-4">
              <button type="button" onClick={() => setShowManualEntry(!showManualEntry)}
                className="text-xs text-primary hover:underline">
                {showManualEntry ? 'Hide manual key' : "Can't scan? Enter key manually"}
              </button>
            </div>
            {showManualEntry && (
              <div className="p-3 bg-gray-50 rounded-lg mb-4">
                <p className="text-xs text-gray mb-1">Manual entry key:</p>
                <code className="text-xs font-mono text-black break-all select-all">{setupData.manualEntryKey}</code>
              </div>
            )}
            <form onSubmit={handleReSetupVerify} className="space-y-4">
              <Input label="Verification Code" type="text" inputMode="numeric" maxLength={6} autoFocus
                placeholder="000000" value={setupCode}
                onChange={(e) => setSetupCode(e.target.value.replace(/\D/g, ''))} />
              <Input label="Password" type="password" autoComplete="current-password"
                placeholder="Your account password" value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)} />
              <p className="text-xs text-gray">
                Password locks your new 2FA secret. Not stored or transmitted afterward.
              </p>
              {error && <p className="text-sm text-red-600">{error}</p>}
              <Button type="submit" variant="primary" className="w-full" isLoading={isLoading}
                disabled={setupCode.length !== 6 || !setupPassword}>
                Verify &amp; Continue
              </Button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
