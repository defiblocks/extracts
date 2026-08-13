import { useState, useRef, useEffect } from 'react';
import { KeyRound, Eye, EyeOff, Shield, Mail } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import * as api from '../api/client';
import { getOrCreateDeviceKeys, signChallenge, signPasswordResetChallenge, signReprovisionChallenge, isDeviceKeySupported } from '../lib/device-keys';
import { QRCodeSVG } from 'qrcode.react';

interface UnlockProps {
  onUnlock: () => void;
}

type DeviceState = 'loading' | 'unsupported' | 'checking' | 'otp_sent' | 'login';
type ResetState = 'hidden' | 'not_trusted' | 'form' | 'success';

export function Unlock({ onUnlock }: UnlockProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [needs2fa, setNeeds2fa] = useState(false);
  const [walletLocked, setWalletLocked] = useState(true);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [lockoutMessage, setLockoutMessage] = useState('');
  const [trustedDevicesEnabled, setTrustedDevicesEnabled] = useState(false);
  const [deviceState, setDeviceState] = useState<DeviceState>('loading');
  const [emailOtp, setEmailOtp] = useState('');
  const [devicePubkey, setDevicePubkey] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const deviceCheckRan = useRef(false);

  // Password reset state
  const [resetState, setResetState] = useState<ResetState>('hidden');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resetTotpCode, setResetTotpCode] = useState('');
  const [resetError, setResetError] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);

  // TOTP reprovision state (lost authenticator)
  type ReprovisionState = 'hidden' | 'not_trusted' | 'email' | 'otp' | 'waiting_approval' | 'new_totp' | 'confirm' | 'done';
  const [reprovisionState, setReprovisionState] = useState<ReprovisionState>('hidden');
  const [rpEmail, setRpEmail] = useState('');
  const [rpOtp, setRpOtp] = useState('');
  const [rpRequestId, setRpRequestId] = useState('');
  const [rpApprovalId, setRpApprovalId] = useState('');
  const [rpTotpUri, setRpTotpUri] = useState('');
  const [rpConfirmCode, setRpConfirmCode] = useState('');
  const [rpError, setRpError] = useState('');
  const [rpLoading, setRpLoading] = useState(false);
  const rpPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    return () => { if (rpPollRef.current) clearInterval(rpPollRef.current); };
  }, []);

  useEffect(() => {
    // Guard against double-execution (React StrictMode / component remount)
    if (deviceCheckRan.current) return;
    deviceCheckRan.current = true;

    // Check wallet state + prepare device key for auth
    (async () => {
      try {
        const status = await api.getStatus();
        setNeeds2fa(status.twoFactorEnforceable ?? status.twoFactorEnabled);
        setWalletLocked(!status.unlocked);
        setTrustedDevicesEnabled(true);

        // Prepare device key (needed for /auth device signature)
        const supported = await isDeviceKeySupported();
        if (supported) {
          const pubkey = await getOrCreateDeviceKeys();
          setDevicePubkey(pubkey);
        }
        // Always go straight to login — device check happens inside /auth
        // after password + TOTP are verified (prevents unauthenticated email spam)
        setDeviceState('login');
      } catch {
        setDeviceState('login');
      }
    })();
  }, []);

  useEffect(() => {
    if (deviceState === 'login') inputRef.current?.focus();
  }, [deviceState]);

  // Email OTP verification for new device
  const handleVerifyDevice = async () => {
    if (!emailOtp.trim() || emailOtp.length < 6) return;
    setIsLoading(true);
    setError('');
    try {
      const result = await api.verifyDevice(devicePubkey, emailOtp);
      if (result.status === 'APPROVED') {
        setDeviceState('login');
        setEmailOtp('');
      } else {
        setError('Verification failed');
      }
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Verification failed');
    } finally {
      setIsLoading(false);
    }
  };

  // Verify that THIS device is trusted by the enclave (not just that the
  // browser has a local Ed25519 key). Both password reset and TOTP
  // reprovision require a trusted device signature — showing the form
  // first and failing at submit is a worse UX than checking up-front.
  const checkDeviceTrusted = async (): Promise<boolean> => {
    if (!devicePubkey) return false;
    try {
      const challenge = await api.getDeviceChallenge(devicePubkey, 'device-status');
      const sig = await signChallenge(devicePubkey, challenge.nonce, challenge.expiresAt);
      const status = await api.checkDeviceStatus(devicePubkey, challenge.nonce, challenge.expiresAt, sig);
      return status.status === 'APPROVED';
    } catch {
      return false;
    }
  };

  const handleForgotPassword = async () => {
    setResetError('');
    if (!await checkDeviceTrusted()) { setResetState('not_trusted'); return; }
    setResetState('form');
  };

  // ─── Lost Authenticator Flow ───
  const handleLostAuthenticator = async () => {
    setRpError('');
    if (!await checkDeviceTrusted()) { setReprovisionState('not_trusted'); return; }
    setReprovisionState('email');
  };

  const handleRpEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rpEmail.includes('@')) return;
    setRpLoading(true);
    setRpError('');
    try {
      const challenge = await api.getDeviceChallenge(devicePubkey, 'totp_reprovision_request');
      const sig = await signChallenge(devicePubkey, challenge.nonce, challenge.expiresAt);
      const res = await api.requestTotpReprovision({
        email: rpEmail, devicePubkey, deviceNonce: challenge.nonce,
        deviceExpiresAt: challenge.expiresAt, deviceSignature: sig,
      });
      if (res.error) { setRpError(res.error); return; }
      setRpRequestId(res.requestId || '');
      setRpApprovalId(res.approvalId || '');
      setReprovisionState('otp');
    } catch (err) {
      setRpError(err instanceof api.ApiError ? err.message : 'Failed to send code');
    } finally { setRpLoading(false); }
  };

  const handleRpOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // OTP entered — now wait for RIFT approval before sending to enclave
    setReprovisionState('waiting_approval');
    setRpError('');
    // Start polling for cosign approval
    if (rpPollRef.current) clearInterval(rpPollRef.current);
    rpPollRef.current = setInterval(async () => {
      try {
        // Try to complete reprovision (will fail if not yet approved)
        const challenge = await api.getDeviceChallenge(devicePubkey, 'auth');
        const v2Sig = await signReprovisionChallenge(devicePubkey, challenge.nonce, challenge.expiresAt, rpRequestId, rpApprovalId);
        const res = await api.reprovisionTotp({
          emailOtp: rpOtp, requestId: rpRequestId, approvalId: rpApprovalId,
          devicePubkey, deviceNonce: challenge.nonce, deviceExpiresAt: challenge.expiresAt, deviceSignature: v2Sig,
        });
        if (res.success && res.totpUri) {
          if (rpPollRef.current) clearInterval(rpPollRef.current);
          setRpTotpUri(res.totpUri);
          setReprovisionState('new_totp');
        }
      } catch (err) {
        // Only keep polling for "not yet approved" — stop on terminal errors
        const msg = err instanceof api.ApiError ? err.message : '';
        if (msg.includes('not yet granted') || msg.includes('Approval not yet')) {
          // Expected — keep polling
        } else if (msg) {
          // Terminal error — stop polling and show it
          if (rpPollRef.current) clearInterval(rpPollRef.current);
          setRpError(msg);
          setReprovisionState('email');
        }
        // Network errors (no msg) — keep polling, may recover
      }
    }, 5000);
    // Auto-stop after 30min
    setTimeout(() => {
      if (rpPollRef.current) { clearInterval(rpPollRef.current); setReprovisionState('email'); setRpError('Request expired'); }
    }, 30 * 60 * 1000);
  };

  const handleRpConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setRpLoading(true);
    setRpError('');
    try {
      const res = await api.confirmTotpReprovision(rpConfirmCode);
      if (res.error) { setRpError(res.error); setRpLoading(false); return; }
      setReprovisionState('done');
    } catch (err) {
      setRpError(err instanceof api.ApiError ? err.message : 'Confirmation failed');
    } finally { setRpLoading(false); }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      setResetError('Passwords do not match');
      return;
    }
    if (newPassword.length < 8) {
      setResetError('Password must be at least 8 characters');
      return;
    }
    setResetLoading(true);
    setResetError('');
    try {
      // Build action-bound device signature (v2 format for password_reset)
      let device: { devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string } | undefined;
      if (devicePubkey) {
        const challenge = await api.getDeviceChallenge(devicePubkey, 'password_reset');
        const sig = await signPasswordResetChallenge(devicePubkey, challenge.nonce, challenge.expiresAt);
        device = { devicePubkey, deviceNonce: challenge.nonce, deviceExpiresAt: challenge.expiresAt, deviceSignature: sig };
      }
      const res = await api.resetPassword({
        totpCode: resetTotpCode,
        newPassword,
        ...device,
      });
      if (res.error) {
        setResetError(res.error);
      } else {
        setResetState('success');
      }
    } catch (err) {
      setResetError(err instanceof api.ApiError ? err.message : 'Reset failed');
    } finally {
      setResetLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim() || isLoading) return;
    if (needs2fa && !code.trim()) return;

    setError('');
    setLockoutMessage('');
    setIsLoading(true);

    try {
      // Build device signature if trusted devices enabled
      let device: { devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string } | undefined;
      if (trustedDevicesEnabled && devicePubkey) {
        const challenge = await api.getDeviceChallenge(devicePubkey, 'auth');
        const sig = await signChallenge(devicePubkey, challenge.nonce, challenge.expiresAt);
        device = { devicePubkey, deviceNonce: challenge.nonce, deviceExpiresAt: challenge.expiresAt, deviceSignature: sig };
      }

      const authRes = await api.auth(password, needs2fa ? code : undefined, device);
      if (authRes.error) {
        if (authRes.code === 'TWO_FACTOR_REQUIRED') {
          setNeeds2fa(true);
          setError('Enter your 2FA code');
          return;
        }
        if (authRes.code === 'DEVICE_VERIFICATION_REQUIRED') {
          // Password + TOTP correct, but device unknown — OTP email sent by server
          setDeviceState('otp_sent');
          setError('');
          return;
        }
        if (authRes.code === 'DEVICE_NOT_TRUSTED') {
          setError('Device not recognized. Enter your password and 2FA to send a verification code.');
          return;
        }
        if (authRes.error.includes('Too many')) {
          setLockoutMessage(authRes.error);
        } else {
          setError(authRes.error);
        }
        return;
      }
      if (authRes.token) {
        api.setAuthToken(authRes.token);
      }

      if (walletLocked) {
        const res = await api.unlock(password);
        if (res.error) {
          setError(res.error);
        } else {
          onUnlock();
        }
      } else {
        onUnlock();
      }
    } catch (err) {
      if (err instanceof api.ApiError) {
        if (err.status === 429 || err.message.includes('Too many')) {
          setLockoutMessage(err.message);
        } else {
          setError(err.message || 'Invalid password');
        }
      } else {
        setError('Connection error. Is the server running?');
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Device unsupported
  if (deviceState === 'unsupported') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <Shield className="h-8 w-8 mx-auto mb-2 text-red-500" />
            <CardTitle>Browser Not Supported</CardTitle>
            <CardDescription>
              This browser does not support secure device verification (Ed25519).
              Please use Chrome 113+, Firefox 130+, or Safari 17+.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  // Loading / checking device
  if (deviceState === 'loading' || deviceState === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardContent className="py-8 text-center">
            <div className="animate-spin h-8 w-8 border-2 border-gray-300 border-t-gray-600 rounded-full mx-auto mb-3" />
            <p className="text-sm text-gray-500">Verifying device...</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  // OTP sent (by /auth after password+TOTP verified) — user enters the code
  if (deviceState === 'otp_sent') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <Mail className="h-8 w-8 mx-auto mb-2 text-blue-500" />
            <CardTitle>Check Your Email</CardTitle>
            <CardDescription>
              A verification code has been sent to your registered email. Enter it below to trust this browser.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {error && <Alert type="error">{error}</Alert>}
              <Input
                type="text"
                inputMode="numeric"
                maxLength={6}
                label="Verification Code"
                value={emailOtp}
                onChange={(e) => setEmailOtp(e.target.value)}
                placeholder="6-digit code from email"
                autoComplete="one-time-code"
                autoFocus
              />
              <Button
                onClick={handleVerifyDevice}
                className="w-full"
                size="lg"
                isLoading={isLoading}
                disabled={emailOtp.length < 6}
              >
                Verify Device
              </Button>
              <button
                onClick={() => { setDeviceState('login'); setError(''); setEmailOtp(''); }}
                className="w-full text-xs text-gray-400 hover:text-gray-600"
              >
                Back to login (resend code)
              </button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // ─── TOTP Reprovision Views ───
  if (reprovisionState === 'not_trusted') {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><Shield className="h-8 w-8 mx-auto mb-2 text-amber-500" /><CardTitle>Cannot Reset Authenticator</CardTitle><CardDescription>TOTP recovery requires a trusted device.</CardDescription></CardHeader><CardContent><button onClick={() => setReprovisionState('hidden')} className="w-full text-sm text-gray hover:text-black">← Back to login</button></CardContent></Card></div>);
  }
  if (reprovisionState === 'email') {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><Mail className="h-8 w-8 mx-auto mb-2 text-blue-500" /><CardTitle>Recover Authenticator</CardTitle><CardDescription>Enter the email address registered with your account.</CardDescription></CardHeader><CardContent><form onSubmit={handleRpEmailSubmit} className="space-y-4">{rpError && <Alert type="error">{rpError}</Alert>}<Input type="email" label="Account Email" value={rpEmail} onChange={e => setRpEmail(e.target.value)} placeholder="your@email.com" autoFocus /><Button type="submit" className="w-full" size="lg" isLoading={rpLoading} disabled={!rpEmail.includes('@')}>Send Verification Code</Button></form><button onClick={() => { setReprovisionState('hidden'); setRpError(''); }} className="w-full text-sm text-gray hover:text-black mt-3">← Back to login</button></CardContent></Card></div>);
  }
  if (reprovisionState === 'otp') {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><Mail className="h-8 w-8 mx-auto mb-2 text-blue-500" /><CardTitle>Enter Verification Code</CardTitle><CardDescription>If this email matches your account, a code was sent. Enter it below, then approve in your RIFT dashboard. If no email arrives within a minute, check the address and restart.</CardDescription></CardHeader><CardContent><form onSubmit={handleRpOtpSubmit} className="space-y-4">{rpError && <Alert type="error">{rpError}</Alert>}<Input type="text" inputMode="numeric" maxLength={6} label="Email Code" value={rpOtp} onChange={e => setRpOtp(e.target.value.replace(/\D/g, ''))} placeholder="000000" autoFocus /><Button type="submit" className="w-full" size="lg" disabled={rpOtp.length < 6}>Continue</Button></form><button onClick={() => { setReprovisionState('email'); setRpOtp(''); setRpError(''); }} className="w-full text-sm text-gray hover:text-black mt-3">← Back</button></CardContent></Card></div>);
  }
  if (reprovisionState === 'waiting_approval') {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><div className="animate-spin h-8 w-8 border-2 border-blue-300 border-t-blue-600 rounded-full mx-auto mb-3" /><CardTitle>Waiting for Approval</CardTitle><CardDescription>Approve the TOTP reprovision request in your RIFT dashboard. This page updates automatically.</CardDescription></CardHeader><CardContent><button onClick={() => { if (rpPollRef.current) clearInterval(rpPollRef.current); setReprovisionState('hidden'); setRpError(''); }} className="w-full text-sm text-gray hover:text-black">Cancel</button></CardContent></Card></div>);
  }
  if (reprovisionState === 'new_totp' && rpTotpUri) {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><CardTitle>Scan New QR Code</CardTitle><CardDescription>Scan this with your authenticator app, then enter the first code.</CardDescription></CardHeader><CardContent className="space-y-4"><div className="flex justify-center p-4 bg-white rounded-lg border"><QRCodeSVG value={rpTotpUri} size={180} className="max-w-[180px] w-full h-auto" /></div><form onSubmit={handleRpConfirm} className="space-y-4">{rpError && <Alert type="error">{rpError}</Alert>}<Input type="text" inputMode="numeric" maxLength={6} label="Authenticator Code" value={rpConfirmCode} onChange={e => setRpConfirmCode(e.target.value.replace(/\D/g, ''))} placeholder="000000" autoFocus /><Button type="submit" className="w-full" size="lg" isLoading={rpLoading} disabled={rpConfirmCode.length < 6}>Confirm &amp; Activate</Button></form></CardContent></Card></div>);
  }
  if (reprovisionState === 'done') {
    return (<div className="min-h-screen flex items-center justify-center p-4"><Card className="w-full max-w-sm"><CardHeader className="text-center"><div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-green-100"><Shield className="h-6 w-6 text-green-600" /></div><CardTitle>Authenticator Reset</CardTitle><CardDescription>Your new authenticator is active. You can now log in.</CardDescription></CardHeader><CardContent><Button onClick={() => { setReprovisionState('hidden'); setRpEmail(''); setRpOtp(''); setRpConfirmCode(''); setRpTotpUri(''); }} className="w-full" size="lg">Back to Login</Button></CardContent></Card></div>);
  }

  // Password reset: device not trusted
  if (resetState === 'not_trusted') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <Shield className="h-8 w-8 mx-auto mb-2 text-amber-500" />
            <CardTitle>Cannot Reset Password</CardTitle>
            <CardDescription>
              Password reset requires a trusted device.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <button
              onClick={() => setResetState('hidden')}
              className="w-full text-sm text-gray hover:text-black transition-colors"
            >
              ← Back to login
            </button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Password reset: form
  if (resetState === 'form') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <KeyRound className="h-8 w-8 mx-auto mb-2 text-primary-dark" />
            <CardTitle>Reset Password</CardTitle>
            <CardDescription>
              Enter your new password and authenticator code.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleResetPassword} className="space-y-4">
              {resetError && <Alert type="error">{resetError}</Alert>}

              <div className="relative">
                <Input
                  type={showNewPassword ? 'text' : 'password'}
                  label="New Password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="8+ characters"
                  autoComplete="new-password"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => setShowNewPassword(!showNewPassword)}
                  className="absolute right-3 top-[34px] text-gray hover:text-gray-dark transition-colors"
                  tabIndex={-1}
                >
                  {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <div className="relative">
                <Input
                  type={showNewPassword ? 'text' : 'password'}
                  label="Confirm Password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat new password"
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPassword(!showNewPassword)}
                  className="absolute right-3 top-[34px] text-gray hover:text-gray-dark transition-colors"
                  tabIndex={-1}
                >
                  {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <Input
                type="text"
                inputMode="numeric"
                maxLength={6}
                label="Authenticator Code"
                value={resetTotpCode}
                onChange={(e) => setResetTotpCode(e.target.value.replace(/\D/g, ''))}
                placeholder="6-digit code"
                autoComplete="one-time-code"
              />

              <Button
                type="submit"
                className="w-full"
                size="lg"
                isLoading={resetLoading}
                disabled={newPassword.length < 8 || !confirmPassword || resetTotpCode.length < 6}
              >
                Reset Password
              </Button>

              <button
                type="button"
                onClick={() => {
                  setResetState('hidden');
                  setNewPassword('');
                  setConfirmPassword('');
                  setResetTotpCode('');
                  setResetError('');
                }}
                className="w-full text-sm text-gray hover:text-black transition-colors"
              >
                ← Back to login
              </button>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Password reset: success
  if (resetState === 'success') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader className="text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-green-100">
              <Shield className="h-6 w-6 text-green-600" />
            </div>
            <CardTitle>Password Reset</CardTitle>
            <CardDescription>
              Your password has been updated. You can now log in with your new password.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              onClick={() => {
                setResetState('hidden');
                setNewPassword('');
                setConfirmPassword('');
                setResetTotpCode('');
                setPassword('');
                setCode('');
              }}
              className="w-full"
              size="lg"
            >
              Back to Login
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Normal login form (device approved or feature flag OFF)
  const title = walletLocked ? 'Unlock DeFi Tracker' : 'Session Expired';
  const description = walletLocked
    ? (needs2fa ? 'Enter your password and 2FA code to unlock' : 'Enter your password to unlock')
    : (needs2fa ? 'Enter your password and 2FA code to continue' : 'Enter your password to continue');

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-primary-light">
            <KeyRound className="h-6 w-6 text-gray-dark" />
          </div>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {lockoutMessage && (
              <Alert type="warning">{lockoutMessage}</Alert>
            )}
            {error && <Alert type="error">{error}</Alert>}

            <div className="relative">
              <Input
                ref={inputRef}
                type={showPassword ? 'text' : 'password'}
                label="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                autoComplete="current-password"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-[34px] text-gray hover:text-gray-dark transition-colors"
                tabIndex={-1}
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>

            {needs2fa && (
              <Input
                type="text"
                inputMode="numeric"
                maxLength={6}
                label="2FA Code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="6-digit code"
                autoComplete="one-time-code"
              />
            )}

            <Button
              type="submit"
              className="w-full"
              size="lg"
              isLoading={isLoading}
              disabled={!password.trim() || (needs2fa && code.length < 6)}
            >
              {walletLocked ? 'Unlock' : 'Log In'}
            </Button>

            {needs2fa && (
              <div className="flex flex-col gap-1 pt-1">
                <button type="button" onClick={handleForgotPassword}
                  className="w-full text-xs text-gray hover:text-black transition-colors">
                  Forgot password?
                </button>
                <button type="button" onClick={handleLostAuthenticator}
                  className="w-full text-xs text-gray hover:text-black transition-colors">
                  Lost authenticator?
                </button>
              </div>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
