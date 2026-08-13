'use client';

import { useState, useEffect, Suspense } from 'react';
import { signIn, useSession } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/routing';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';

// Map error messages to user-friendly text
function getErrorMessage(error: string): { message: string; type: 'credentials' | 'verification' | 'suspended' | 'oauth' | 'general' } {
  const errorLower = error.toLowerCase();

  // Check for email verification error first (most specific)
  if (errorLower.includes('verify your email') || errorLower.includes('email not verified') || errorLower.includes('verify_email')) {
    return { message: 'Please verify your email address before signing in.', type: 'verification' };
  }
  if (errorLower.includes('suspended')) {
    return { message: 'Your account has been suspended. Please contact support.', type: 'suspended' };
  }
  if (errorLower.includes('oauth') || errorLower.includes('sign in with your')) {
    return { message: error, type: 'oauth' };
  }
  // Credentials errors (invalid email/password, wrong credentials, etc.)
  if (errorLower.includes('invalid email or password') || errorLower.includes('credentialssignin') || errorLower.includes('configuration')) {
    return { message: 'Invalid email or password. Please check your credentials and try again.', type: 'credentials' };
  }

  return { message: error || 'An error occurred during sign in.', type: 'general' };
}

function LoginContent() {
  const t = useTranslations('auth');
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, status } = useSession();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [showTwoFactor, setShowTwoFactor] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<{ message: string; type: string } | null>(null);

  // Detect if we're on a custom domain (not rift.ge or localhost)
  const isCustomDomain = typeof window !== 'undefined' &&
    !['rift.ge', 'www.rift.ge', 'localhost'].includes(window.location.hostname);

  const verified = searchParams.get('verified') === 'true';
  const errorParam = searchParams.get('error');

  // Redirect to dashboard if already logged in. Check session.user.id too —
  // the JWT callback wipes id to '' when a token is disabled (e.g. issued
  // before sessionsInvalidatedAt). Treating a disabled token as "authenticated"
  // causes a redirect loop between /login and /dashboard.
  useEffect(() => {
    if (status === 'authenticated' && session?.user?.id) {
      router.push('/dashboard');
    }
  }, [status, session, router]);

  // Show loading while checking session
  if (status === 'loading') {
    return (
      <Card variant="elevated">
        <CardContent className="flex items-center justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
        </CardContent>
      </Card>
    );
  }

  // Don't render login form if a valid session exists (redirect imminent).
  // A "disabled" token shows status=authenticated but has empty user.id —
  // render the form so the user can re-authenticate.
  if (status === 'authenticated' && session?.user?.id) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError(null);

    try {
      // First, check account status before attempting login
      if (!showTwoFactor) {
        const checkResponse = await fetch('/api/auth/check-account', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });

        const checkData = await checkResponse.json();

        if (checkData.code === 'USE_CUSTOM_DOMAIN') {
          setError({
            message: `Please sign in at https://${checkData.domain}`,
            type: 'general'
          });
          setIsLoading(false);
          return;
        }

        if (checkData.code === 'INVALID_CREDENTIALS') {
          setError({ message: 'Invalid email or password. Please check your credentials and try again.', type: 'credentials' });
          setIsLoading(false);
          return;
        }

        if (checkData.code === 'EMAIL_NOT_VERIFIED') {
          // Automatically resend verification email
          await fetch('/api/auth/resend-verification', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email }),
          });

          setError({
            message: 'Your email is not verified. We\'ve sent a new verification link to your email.',
            type: 'verification'
          });
          setIsLoading(false);
          return;
        }

        if (checkData.code === 'ACCOUNT_SUSPENDED') {
          setError({ message: 'Your account has been suspended. Please contact support.', type: 'suspended' });
          setIsLoading(false);
          return;
        }

        if (checkData.code === 'OAUTH_ACCOUNT') {
          setError({ message: `This account uses ${checkData.provider} login. Please use the ${checkData.provider} button below.`, type: 'oauth' });
          setIsLoading(false);
          return;
        }

        if (checkData.code === '2FA_REQUIRED') {
          setShowTwoFactor(true);
          setIsLoading(false);
          return;
        }
      }

      // Proceed with actual sign in
      const result = await signIn('credentials', {
        email,
        password,
        totpCode: showTwoFactor ? totpCode : undefined,
        redirect: false,
      });

      if (result?.error) {
        if (result.error === '2FA_REQUIRED') {
          setShowTwoFactor(true);
          setIsLoading(false);
          return;
        }
        setError(getErrorMessage(result.error));
      } else if (result?.ok) {
        router.push('/dashboard');
      }
    } catch {
      setError({ message: 'An unexpected error occurred. Please try again.', type: 'general' });
    } finally {
      setIsLoading(false);
    }
  };

  const handleOAuthSignIn = async (provider: 'google') => {
    setIsLoading(true);
    try {
      if (isCustomDomain) {
        // OAuth must go through rift.ge because Google callback URLs
        // are registered there. Redirect to rift.ge's oauth-redirect page
        // which calls signIn() with proper CSRF handling. After auth,
        // rift.ge generates a handoff token and redirects back here.
        const returnDomain = window.location.hostname;
        window.location.href = `https://rift.ge/oauth-redirect?provider=${provider}&returnDomain=${encodeURIComponent(returnDomain)}`;
        return;
      }
      await signIn(provider, { callbackUrl: '/dashboard' });
    } catch {
      setError({ message: 'Failed to sign in with OAuth', type: 'oauth' });
      setIsLoading(false);
    }
  };

  return (
    <Card variant="elevated">
      <CardHeader>
        <CardTitle className="text-2xl font-serif text-center">
          {showTwoFactor ? t('twoFactor.title') : t('login')}
        </CardTitle>
        <CardDescription className="text-center">
          {showTwoFactor
            ? t('twoFactor.enterCode')
            : 'Sign in to your RIFT account'}
        </CardDescription>
      </CardHeader>

      <CardContent>
        {verified && (
          <div className="mb-4 p-3 bg-green-50 text-green-700 rounded-lg text-sm">
            Your email has been verified. You can now sign in.
          </div>
        )}

        {errorParam && (
          <div className="mb-4 p-3 bg-red-50 text-red-700 rounded-lg text-sm">
            {errorParam === 'invalid_token' && 'Invalid verification link'}
            {errorParam === 'expired_token' && 'Verification link has expired'}
            {errorParam === 'USE_CUSTOM_DOMAIN' && (() => {
              const domain = searchParams.get('domain');
              const isValidDomain = domain && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(domain);
              return isValidDomain ? (
                <>
                  Please sign in at your organization&apos;s domain:{' '}
                  <a href={`https://${domain}/login`} className="font-medium underline">
                    {domain}
                  </a>
                </>
              ) : (
                'Please sign in at your organization&apos;s custom domain.'
              );
            })()}
            {errorParam === 'AccessDenied' && !isCustomDomain && (
              'Team members must sign in at their organization\'s custom domain.'
            )}
            {errorParam === 'AccessDenied' && isCustomDomain && (
              'Access denied. Please try again.'
            )}
            {errorParam === 'oauth_requires_2fa' && (
              'Google sign-in requires two-factor authentication.'
            )}
            {errorParam === 'invite_pending' && (
              'Please accept your team-member invitation email first. Check your inbox (and spam folder) for the invite link.'
            )}
            {errorParam === 'member_deactivated' && (
              'Your team-member access has been deactivated. Please contact your organization administrator.'
            )}
            {errorParam === 'account_suspended' && (
              'This account has been suspended. Please contact support if you believe this is an error.'
            )}
          </div>
        )}

        {error && (
          <div className={`mb-4 p-3 rounded-lg text-sm ${
            error.type === 'verification'
              ? 'bg-blue-50 text-blue-700 border border-blue-200'
              : 'bg-red-50 text-red-700'
          }`}>
            <p>{error.message}</p>
            {error.type === 'verification' && (
              <p className="mt-2 text-xs">
                Check your inbox and spam folder. The link expires in 24 hours.
              </p>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {!showTwoFactor ? (
            <>
              <Input
                label={t('email')}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
                required
                autoComplete="email"
              />

              <Input
                label={t('password')}
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                required
                autoComplete="current-password"
              />

              <div className="flex justify-end">
                <Link
                  href="/forgot-password"
                  className="text-sm text-gray-dark hover:text-black"
                >
                  {t('forgotPassword')}
                </Link>
              </div>
            </>
          ) : (
            <Input
              label={t('twoFactor.enterCode')}
              type="text"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              placeholder="000000"
              required
              autoComplete="one-time-code"
              maxLength={6}
              pattern="[0-9]{6}"
            />
          )}

          <Button
            type="submit"
            variant="primary"
            className="w-full"
            isLoading={isLoading}
          >
            {t('login')}
          </Button>
        </form>

        {!showTwoFactor && (
          <>
            <div className="relative my-6">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-gray-light" />
              </div>
              <div className="relative flex justify-center text-sm">
                <span className="px-2 bg-white text-gray">or continue with</span>
              </div>
            </div>

            <Button
              type="button"
              variant="outline"
              onClick={() => handleOAuthSignIn('google')}
              disabled={isLoading}
              className="w-full"
            >
              <svg className="w-5 h-5 mr-2" viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="currentColor"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="currentColor"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                />
                <path
                  fill="currentColor"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                />
              </svg>
              Continue with Google
            </Button>
          </>
        )}

        {showTwoFactor && (
          <div className="mt-4 text-center space-y-2">
            <div>
              <button
                type="button"
                onClick={async () => {
                  setIsLoading(true);
                  setError(null);
                  // Create a twoFactorPending session (password verified, TOTP skipped).
                  // /2fa shows the email-OTP recovery flow.
                  const result = await signIn('credentials', {
                    email,
                    password,
                    recoveryMode: 'true',
                    redirect: false,
                  });
                  setIsLoading(false);
                  if (result?.error) {
                    setError(getErrorMessage(result.error));
                  } else if (result?.ok) {
                    router.push('/2fa');
                  }
                }}
                className="text-sm text-primary-dark hover:underline"
                disabled={isLoading}
              >
                Lost access to your authenticator?
              </button>
            </div>
            <div>
              <button
                type="button"
                onClick={() => setShowTwoFactor(false)}
                className="text-sm text-gray-dark hover:text-black"
              >
                ← Back to login
              </button>
            </div>
          </div>
        )}
      </CardContent>

      {!showTwoFactor && !isCustomDomain && (
        <CardFooter className="justify-center">
          <p className="text-sm text-gray">
            {t('noAccount')}{' '}
            <Link href="/register" className="text-black font-medium hover:underline">
              {t('register')}
            </Link>
          </p>
        </CardFooter>
      )}
    </Card>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={
      <Card variant="elevated">
        <CardContent className="flex items-center justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
        </CardContent>
      </Card>
    }>
      <LoginContent />
    </Suspense>
  );
}
