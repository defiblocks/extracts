'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Link } from '@/i18n/routing';
import Image from 'next/image';
import { ChevronLeft, Check } from 'lucide-react';

interface SetupData {
  qrCodeUrl: string;
  manualEntryKey: string;
  secret: string;
}

type Step = 'loading' | 'scan' | 'verify' | 'complete';

export default function TwoFactorSetupPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>('loading');
  const [setupData, setSetupData] = useState<SetupData | null>(null);
  const [verificationCode, setVerificationCode] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showManualEntry, setShowManualEntry] = useState(false);

  useEffect(() => {
    initSetup();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initSetup = async () => {
    try {
      const response = await fetch('/api/auth/two-factor/setup');
      const data = await response.json();

      if (!response.ok) {
        if (data.error === 'Two-factor authentication is already enabled') {
          router.push('/dashboard/settings');
          return;
        }
        throw new Error(data.error || 'Failed to initialize 2FA setup');
      }

      setSetupData(data);
      setStep('scan');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize 2FA setup');
      setStep('scan');
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData) return;

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetch('/api/auth/two-factor/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: setupData.secret,
          code: verificationCode,
          password, // Used server-side to derive the DEK wrapping key (dual-key v2)
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to verify code');
      }

      setStep('complete');
      setTimeout(() => {
        router.push('/dashboard/settings');
      }, 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to verify code');
    } finally {
      setIsLoading(false);
    }
  };

  if (step === 'loading') {
    return (
      <div className="max-w-lg mx-auto">
        <Card>
          <CardContent className="py-12">
            <div className="flex flex-col items-center">
              <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full mb-4" />
              <p className="text-gray">Setting up two-factor authentication...</p>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (step === 'complete') {
    return (
      <div className="max-w-lg mx-auto">
        <Card>
          <CardContent className="py-12">
            <div className="flex flex-col items-center text-center">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mb-4">
                <Check className="w-8 h-8 text-green-600" />
              </div>
              <h2 className="text-xl font-semibold text-black mb-2">2FA Enabled Successfully</h2>
              <p className="text-sm text-gray mb-1">Your account is now protected with two-factor authentication.</p>
              <p className="text-xs text-gray">If you ever lose access to your authenticator, you can recover via email verification.</p>
              <p className="text-gray mt-2">Redirecting to settings...</p>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <Link
          href="/dashboard/settings"
          className="p-2 hover:bg-gray-light rounded-lg transition-colors"
        >
          <ChevronLeft className="w-5 h-5 text-gray-dark" />
        </Link>
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">
            Enable Two-Factor Authentication
          </h1>
          <p className="text-gray mt-1">
            Add an extra layer of security to your account
          </p>
        </div>
      </div>

      {/* Progress */}
      <div className="flex items-center gap-2">
        <div className={`flex-1 h-1 rounded ${step === 'scan' || step === 'verify' ? 'bg-primary' : 'bg-gray-light'}`} />
        <div className={`flex-1 h-1 rounded ${step === 'verify' ? 'bg-primary' : 'bg-gray-light'}`} />
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}

      {step === 'scan' && setupData && (
        <Card>
          <CardHeader>
            <CardTitle>Step 1: Scan QR Code</CardTitle>
            <CardDescription>
              Use your authenticator app to scan this QR code
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* QR Code */}
            <div className="flex justify-center">
              <div className="p-4 bg-white border border-gray-light rounded-lg">
                <Image
                  src={setupData.qrCodeUrl}
                  alt="2FA QR Code"
                  width={200}
                  height={200}
                  className="w-48 h-48"
                />
              </div>
            </div>

            {/* Manual entry option */}
            <div className="text-center">
              <button
                type="button"
                onClick={() => setShowManualEntry(!showManualEntry)}
                className="text-sm text-primary hover:underline"
              >
                {showManualEntry ? 'Hide manual entry key' : "Can't scan? Enter key manually"}
              </button>
            </div>

            {showManualEntry && (
              <div className="p-4 bg-gray-50 rounded-lg">
                <p className="text-xs text-gray mb-2">Manual entry key:</p>
                <code className="text-sm font-mono text-black break-all select-all">
                  {setupData.manualEntryKey}
                </code>
              </div>
            )}

            {/* Supported apps */}
            <div className="p-4 bg-blue-50 border border-blue-100 rounded-lg">
              <p className="text-sm font-medium text-blue-900 mb-2">Supported authenticator apps:</p>
              <ul className="text-xs text-blue-800 space-y-1">
                <li>Google Authenticator</li>
                <li>Authy</li>
                <li>1Password</li>
                <li>Microsoft Authenticator</li>
              </ul>
            </div>

            <Button
              variant="primary"
              className="w-full"
              onClick={() => setStep('verify')}
            >
              Continue
            </Button>
          </CardContent>
        </Card>
      )}

      {step === 'verify' && setupData && (
        <Card>
          <CardHeader>
            <CardTitle>Step 2: Verify Setup</CardTitle>
            <CardDescription>
              Enter the 6-digit code from your authenticator app
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleVerify} className="space-y-4">
              <Input
                label="Verification Code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, ''))}
                placeholder="000000"
                className="text-center text-2xl tracking-widest"
                autoFocus
                required
              />

              <Input
                label="Password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Your account password"
                autoComplete="current-password"
                required
              />

              <p className="text-xs text-gray text-center">
                Password is used to lock your 2FA secret — not stored or transmitted in plaintext afterward.
              </p>

              <div className="flex gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep('scan')}
                  className="flex-1"
                >
                  Back
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  isLoading={isLoading}
                  disabled={verificationCode.length !== 6 || !password}
                  className="flex-1"
                >
                  Verify & Enable
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {/* Info */}
      <div className="p-4 bg-gray-50 rounded-lg">
        <p className="text-xs text-gray">
          Two-factor authentication adds an extra layer of security by requiring a code from your
          authenticator app in addition to your password when signing in. If you lose access to your
          authenticator, you can recover your account via email verification.
        </p>
      </div>
    </div>
  );
}
