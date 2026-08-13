import { useState, useEffect } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Eye, EyeOff, Copy, Check, ArrowLeft, Loader2 } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import * as api from '../api/client';

interface SetupProps {
  onComplete: () => void;
  /** Resume from 2FA step — seed is already stored but 2FA was never configured
   *  (e.g. PCR0 approval interrupted setup flow). Skips steps 1-2. */
  resumeTwoFactor?: boolean;
  /** Escape to recovery flow (unlock page) when QR is lost */
  onNeedRecovery?: () => void;
}

type Step = 1 | 2 | 3;

interface SetupData {
  gasWalletAddress: string;
  firstDepositAddress: string;
  totpUri?: string;
  // Recovery codes removed — reprovision via RIFT cosign
}

export function Setup({ onComplete, resumeTwoFactor, onNeedRecovery }: SetupProps) {
  const [step, setStep] = useState<Step>(resumeTwoFactor ? 3 : 1);
  const [resuming, setResuming] = useState(resumeTwoFactor ?? false);

  // Step 1 state
  const [seedPhrase, setSeedPhrase] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [setupToken, setSetupToken] = useState('');
  const [notificationEmail, setNotificationEmail] = useState('');
  const [needsPcr0Approval, setNeedsPcr0Approval] = useState(false);
  // Step 2 state
  const [serverUrl, setServerUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [connecting, setConnecting] = useState(false);

  // Step 3 state
  const [setupData, setSetupData] = useState<SetupData | null>(null);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [totpConfirmCode, setTotpConfirmCode] = useState('');
  const [totpConfirming, setTotpConfirming] = useState(false);
  const [totpConfirmed, setTotpConfirmed] = useState(false);

  // MFA popup state (just-in-time prompt)
  const [showMfaPrompt, setShowMfaPrompt] = useState(false);
  const [mfaCode, setMfaCode] = useState('');

  // Saved from /setup-seed for PCR0 retry (values from closure would be lost)
  const [savedDevicePubkey, setSavedDevicePubkey] = useState<string>();
  const [savedNotificationEmail, setSavedNotificationEmail] = useState<string>();

  // Shared
  const [error, setError] = useState('');

  // ─── Resume 2FA setup (seed exists, 2FA missing) ─────────────────────────
  useEffect(() => {
    if (!resuming) return;
    let cancelled = false;

    (async () => {
      try {
        // Agent may already be running — try to get TOTP URI from /start
        const startRes = await api.startAgent();
        if (cancelled) return;
        if (startRes.totpUri) {
          setSetupData({
            gasWalletAddress: '(see dashboard)',
            firstDepositAddress: '(see dashboard)',
            totpUri: startRes.totpUri,
          });
        } else {
          // Agent started but no TOTP URI — 2FA may already be set up
          // (race condition: user set up 2FA elsewhere). Let them proceed.
          setSetupData({
            gasWalletAddress: '(see dashboard)',
            firstDepositAddress: '(see dashboard)',
          });
        }
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof api.ApiError ? err.message : String(err);
        const data = err instanceof api.ApiError ? err.data as { code?: string } : undefined;
        if (data?.code === 'UPDATE_APPROVAL_REQUIRED') {
          setError('Software update needs approval on your RIFT Dashboard → Settings → DeFi Settings. Approve it, then refresh this page.');
          setNeedsPcr0Approval(true);
        } else {
          setError(`Failed to resume setup: ${msg}`);
        }
      } finally {
        if (!cancelled) setResuming(false);
      }
    })();

    return () => { cancelled = true; };
  }, [resuming]);

  // ─── Step 1: Seed + Password ─────────────────────────────────────────────

  const handleGenerate = async () => {
    setGenerating(true);
    setError('');
    try {
      const res = await api.generateSeed();
      setSeedPhrase(res.seedPhrase);
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Failed to generate seed');
    } finally {
      setGenerating(false);
    }
  };

  const passwordError = (() => {
    if (!password) return undefined;
    if (password.length < 8) return 'Password must be at least 8 characters';
    return undefined;
  })();

  const confirmError = (() => {
    if (!confirmPassword) return undefined;
    if (confirmPassword !== password) return 'Passwords do not match';
    return undefined;
  })();

  const step1Valid =
    setupToken.trim().length > 0 &&
    seedPhrase.trim().split(/\s+/).length >= 12 &&
    password.length >= 8 &&
    password === confirmPassword;

  const handleStep1Next = () => {
    if (!step1Valid) return;
    setError('');
    setStep(2);
  };

  // ─── Step 2: Server Config ───────────────────────────────────────────────

  const handleConnect = async (mfa?: string) => {
    if (!serverUrl.trim() || !apiKey.trim()) return;
    setConnecting(true);
    setError('');

    try {
      // Pillar 8: generate device key and pass pubkey for first-device auto-trust
      let pubkey: string | undefined;
      try {
        const { getOrCreateDeviceKeys } = await import('../lib/device-keys');
        pubkey = await getOrCreateDeviceKeys();
      } catch { /* non-fatal — device key gen may fail in some browsers */ }
      const seedRes = await api.setupSeed(seedPhrase.trim(), password, setupToken.trim(), mfa, pubkey, notificationEmail.trim() || undefined, serverUrl.trim(), apiKey.trim());
      // Security: clear sensitive inputs from React state immediately after KMS encryption
      // Seed is now encrypted in enclave — no reason to keep plaintext in browser memory
      setSeedPhrase('');
      setPassword('');
      setConfirmPassword('');
      if (seedRes.token) {
        api.setAuthToken(seedRes.token);
      }

      // Save for PCR0 retry (closure is lost when handleConnect returns)
      setSavedDevicePubkey(seedRes.devicePubkey);
      setSavedNotificationEmail(seedRes.notificationEmail);

      // Auto-start agent immediately — pass device pubkey + email directly from memory.
      // No localStorage, no disk, no intermediate storage. Values never leave this closure.
      let startTotpUri: string | undefined;
      try {
        const startRes = await api.startAgent(undefined, undefined, seedRes.notificationEmail, seedRes.devicePubkey);
        startTotpUri = startRes.totpUri;
        // Recovery codes removed
        console.log('[setup] Agent auto-started after setup');
      } catch (startErr) {
        const msg = startErr instanceof api.ApiError ? startErr.message : String(startErr);
        const data = startErr instanceof api.ApiError ? startErr.data as { code?: string } : undefined;
        console.error('[setup] Auto-start failed:', msg);
        setConnecting(false);
        if (data?.code === 'UPDATE_APPROVAL_REQUIRED') {
          setError('Software update needs approval on your RIFT Dashboard → Settings → DeFi Settings. Approve it, then click Retry.');
          setNeedsPcr0Approval(true);
        } else {
          setError(`Agent start failed: ${msg}. Your seed is saved — try starting from the Dashboard.`);
        }
        return;
      }

      setSetupData({
        gasWalletAddress: seedRes.gasWalletAddress,
        firstDepositAddress: seedRes.firstDepositAddress,
        totpUri: startTotpUri,
        // Recovery codes removed
      });
      setShowMfaPrompt(false);
      setMfaCode('');
      setStep(3);
    } catch (err) {
      if (err instanceof api.ApiError) {
        const data = err.data as { code?: string } | undefined;
        if (data?.code === 'MFA_REQUIRED') {
          // Show just-in-time MFA prompt
          setShowMfaPrompt(true);
          setError('');
        } else if (data?.code === 'MFA_INVALID') {
          // Wrong/expired code — keep popup open, show error, let user retry
          setMfaCode('');
          setError(err.message);
        } else {
          // Rate limit or other error — close MFA popup so user sees the error
          setShowMfaPrompt(false);
          setNeedsPcr0Approval(false);
          setError(err.message);
        }
      } else {
        setShowMfaPrompt(false);
        setError('Setup failed');
      }
    } finally {
      setConnecting(false);
    }
  };

  // ─── Step 3: Summary ─────────────────────────────────────────────────────

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAddr(text);
      setTimeout(() => setCopiedAddr(null), 2000);
    } catch {
      // Clipboard not available
    }
  };

  // ─── Render ──────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      {/* Just-in-time MFA prompt */}
      {showMfaPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/40" />
          <div className="relative bg-white rounded-xl border border-gray-200 shadow-lg w-full max-w-sm mx-4 p-6">
            <h3 className="text-lg font-semibold text-gray-dark mb-1">AWS MFA Required</h3>
            <p className="text-sm text-gray mb-4">
              Enter the 6-digit code from your authenticator app to securely encrypt your seed.
            </p>
            {error && !needsPcr0Approval && (
              <Alert type="error" className="mb-4">{error}</Alert>
            )}

            {needsPcr0Approval && (
              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-3">
                <p className="text-sm font-semibold text-amber-800">Software Update Approval Required</p>
                <p className="text-xs text-amber-700">
                  A new version needs your approval before the agent can start. Go to your RIFT Dashboard → Settings → DeFi Settings and approve the update.
                </p>
                <Button
                  className="w-full"
                  isLoading={connecting}
                  onClick={async () => {
                    setConnecting(true);
                    setError('');
                    setNeedsPcr0Approval(false);
                    try {
                      const startRes = await api.startAgent(undefined, undefined, savedNotificationEmail, savedDevicePubkey);
                      setSetupData({
                        gasWalletAddress: '(available after activation)',
                        firstDepositAddress: '(available after activation)',
                        totpUri: startRes.totpUri,
                      });
                      setShowMfaPrompt(false);
                      setMfaCode('');
                      setStep(3);
                    } catch (err) {
                      const msg = err instanceof api.ApiError ? err.message : String(err);
                      const data = err instanceof api.ApiError ? err.data as { code?: string } : undefined;
                      if (data?.code === 'UPDATE_APPROVAL_REQUIRED' || msg.includes('approval')) {
                        setNeedsPcr0Approval(true);
                      } else {
                        setError(`Retry failed: ${msg}`);
                      }
                    } finally {
                      setConnecting(false);
                    }
                  }}
                >
                  I've Approved — Continue Setup
                </Button>
              </div>
            )}
            {/* Hide MFA form when PCR0 approval is showing — MFA is already done */}
            {!needsPcr0Approval && (
              <form onSubmit={(e) => { e.preventDefault(); handleConnect(mfaCode.trim()); }}>
                <Input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  label="MFA Code"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value)}
                  placeholder="6-digit code"
                  autoFocus
                />
                <div className="flex gap-3 mt-4">
                  <Button type="button" variant="outline" className="flex-1" onClick={() => { setShowMfaPrompt(false); setMfaCode(''); setNeedsPcr0Approval(false); }}>
                    Cancel
                  </Button>
                  <Button type="submit" className="flex-1" isLoading={connecting} disabled={mfaCode.trim().length < 6}>
                    Confirm
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      <Card className="w-full max-w-lg">
        {/* Step indicator */}
        <CardHeader>
          <div className={`flex items-center justify-center gap-2 mb-4 ${resumeTwoFactor ? 'hidden' : ''}`}>
            {([1, 2, 3] as const).map((s) => (
              <div key={s} className="flex items-center gap-2">
                <div
                  className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium ${
                    s === step
                      ? 'bg-primary text-gray-dark'
                      : s < step
                        ? 'bg-primary-dark text-white'
                        : 'bg-gray-200 text-gray'
                  }`}
                >
                  {s < step ? <Check className="h-4 w-4" /> : s}
                </div>
                {s < 3 && (
                  <div
                    className={`w-8 h-0.5 ${s < step ? 'bg-primary-dark' : 'bg-gray-200'}`}
                  />
                )}
              </div>
            ))}
          </div>

          <CardTitle className="text-center">
            {step === 1 && 'Set Up DeFi Tracker'}
            {step === 2 && 'Connect to RIFT'}
            {step === 3 && (resumeTwoFactor ? 'Complete Two-Factor Setup' : 'Setup Complete')}
          </CardTitle>
          <CardDescription className="text-center">
            {step === 1 && 'Generate or enter a seed phrase and set a password'}
            {step === 2 && 'Configure your RIFT server connection'}
            {step === 3 && (resumeTwoFactor ? 'Scan the QR code to enable two-factor authentication' : 'Your DeFi Tracker is ready')}
          </CardDescription>
        </CardHeader>

        <CardContent>
          {error && (
            <Alert type="error" className="mb-4">
              {error}
            </Alert>
          )}

          {/* ─── Step 1 ──────────────────────────────────────────────── */}
          {step === 1 && (
            <div className="space-y-4">
              <Input
                type="password"
                label="Setup Token"
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
                placeholder="The token you entered during CloudFormation deployment"
                hint="One-time token from your AWS stack setup — verifies you are the server owner"
              />

              <div className="space-y-1.5">
                <label className="block text-sm font-medium text-gray-dark">
                  Seed Phrase
                </label>
                <textarea
                  value={seedPhrase}
                  onChange={(e) => setSeedPhrase(e.target.value)}
                  placeholder="Enter your 12 or 24-word seed phrase, or generate one below"
                  rows={3}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1 hover:border-gray-400 resize-none"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleGenerate}
                  isLoading={generating}
                >
                  Generate New Seed
                </Button>
              </div>

              <div className="relative">
                <Input
                  type={showPassword ? 'text' : 'password'}
                  label="Password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 8 characters"
                  error={passwordError}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-[34px] text-gray hover:text-gray-dark transition-colors"
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <div className="relative">
                <Input
                  type={showConfirm ? 'text' : 'password'}
                  label="Confirm Password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat your password"
                  error={confirmError}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirm(!showConfirm)}
                  className="absolute right-3 top-[34px] text-gray hover:text-gray-dark transition-colors"
                  tabIndex={-1}
                >
                  {showConfirm ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <Input
                type="email"
                label="Notification Email"
                value={notificationEmail}
                onChange={(e) => setNotificationEmail(e.target.value)}
                placeholder="your@email.com — for device verification codes"
              />

              <Button
                className="w-full"
                size="lg"
                disabled={!step1Valid}
                onClick={handleStep1Next}
              >
                Continue
              </Button>
            </div>
          )}

          {/* ─── Step 2 ──────────────────────────────────────────────── */}
          {step === 2 && (
            <div className="space-y-4">
              <Input
                label="Server URL"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://rift.ge"
                hint="Your RIFT server address"
              />
              <Input
                label="API Key"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="rift_agent_..."
                hint="Generate this in your RIFT dashboard under Settings > Agent"
              />
              <div className="flex gap-3">
                <Button
                  variant="outline"
                  onClick={() => {
                    setError('');
                    setStep(1);
                  }}
                >
                  <ArrowLeft className="h-4 w-4" />
                  Back
                </Button>
                <Button
                  className="flex-1"
                  size="lg"
                  isLoading={connecting}
                  disabled={!serverUrl.trim() || !apiKey.trim()}
                  onClick={() => handleConnect()}
                >
                  {connecting ? 'Connecting...' : 'Connect'}
                </Button>
              </div>
            </div>
          )}

          {/* ─── Step 3 ──────────────────────────────────────────────── */}
          {step === 3 && setupData && (
            <div className="space-y-4">
              <Alert type="success">
                DeFi Tracker created and connected to RIFT successfully.
              </Alert>

              <div className="space-y-3">
                <div className="rounded-lg border border-gray-200 p-3">
                  <p className="text-xs font-medium text-gray mb-1">Gas Account</p>
                  <div className="flex items-center gap-2">
                    <code className="text-xs font-mono text-gray-dark break-all flex-1">
                      {setupData.gasWalletAddress}
                    </code>
                    <button
                      onClick={() => copyToClipboard(setupData.gasWalletAddress)}
                      className="text-gray hover:text-gray-dark transition-colors shrink-0"
                    >
                      {copiedAddr === setupData.gasWalletAddress ? (
                        <Check className="h-4 w-4 text-success" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="rounded-lg border border-gray-200 p-3">
                  <p className="text-xs font-medium text-gray mb-1">First Deposit Address</p>
                  <div className="flex items-center gap-2">
                    <code className="text-xs font-mono text-gray-dark break-all flex-1">
                      {setupData.firstDepositAddress}
                    </code>
                    <button
                      onClick={() => copyToClipboard(setupData.firstDepositAddress)}
                      className="text-gray hover:text-gray-dark transition-colors shrink-0"
                    >
                      {copiedAddr === setupData.firstDepositAddress ? (
                        <Check className="h-4 w-4 text-success" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Pillar 8: TOTP QR + Verification */}
              {!totpConfirmed && (
                <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 space-y-3">
                  <p className="text-sm font-semibold text-blue-800">
                    {setupData.totpUri ? 'Set Up Two-Factor Authentication' : 'Verify Two-Factor Authentication'}
                  </p>
                  {setupData.totpUri ? (
                    <>
                      <p className="text-xs text-blue-700">Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.).</p>
                      <div className="flex justify-center p-4 bg-white rounded-lg">
                        <QRCodeSVG value={setupData.totpUri} size={192} />
                      </div>
                    </>
                  ) : (
                    <p className="text-xs text-blue-700">
                      {resumeTwoFactor
                        ? 'The QR code is no longer available (the service restarted). If you already scanned it, enter your code below.'
                        : 'Enter the code from your authenticator app to verify your identity.'}
                    </p>
                  )}
                  <form onSubmit={async (e) => {
                    e.preventDefault();
                    if (totpConfirmCode.length < 6) return;
                    setTotpConfirming(true);
                    setError('');
                    try {
                      const res = await api.acknowledgeTotpSetup(totpConfirmCode.trim());
                      if (res.success) {
                        setTotpConfirmed(true);
                      } else {
                        setError((res as unknown as { error?: string }).error || 'Invalid code');
                      }
                    } catch (err) {
                      setError(err instanceof api.ApiError ? err.message : 'Verification failed');
                    } finally {
                      setTotpConfirming(false);
                    }
                  }} className="space-y-2">
                    <Input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      label="Verify — enter the code from your authenticator"
                      value={totpConfirmCode}
                      onChange={(e) => setTotpConfirmCode(e.target.value)}
                      placeholder="6-digit code"
                    />
                    <Button type="submit" className="w-full" isLoading={totpConfirming} disabled={totpConfirmCode.length < 6}>
                      Verify Code
                    </Button>
                  </form>
                </div>
              )}

              {totpConfirmed && (
                <Alert type="success">Two-factor authentication verified and active.</Alert>
              )}

              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
                If you lose access to your authenticator, you can recover via email verification + RIFT dashboard approval.
              </p>

              {resumeTwoFactor && !setupData.totpUri && !totpConfirmed && onNeedRecovery && (
                <button
                  type="button"
                  onClick={onNeedRecovery}
                  className="w-full text-sm text-blue-600 underline hover:text-blue-800"
                >
                  Don't have the code? Use the recovery flow
                </button>
              )}

              <Button className="w-full" size="lg" disabled={!totpConfirmed} onClick={onComplete}>
                Go to Dashboard
              </Button>
            </div>
          )}

          {/* Loading fallback for step 3 if setupData not ready */}
          {step === 3 && !setupData && !error && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-gray" />
            </div>
          )}
          {step === 3 && !setupData && error && resumeTwoFactor && (
            <div className="space-y-3">
              <Button className="w-full" onClick={() => { setError(''); setResuming(true); }}>
                Retry
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
