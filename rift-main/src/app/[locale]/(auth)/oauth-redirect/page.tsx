'use client';

import { useEffect } from 'react';
import { signIn } from 'next-auth/react';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { Card, CardContent } from '@/components/ui/card';

const ALLOWED_PROVIDERS = ['google'];

function OAuthRedirectContent() {
  const searchParams = useSearchParams();
  const rawProvider = searchParams.get('provider') || 'google';
  const provider = ALLOWED_PROVIDERS.includes(rawProvider) ? rawProvider : 'google';
  const returnDomain = searchParams.get('returnDomain');

  useEffect(() => {
    if (returnDomain) {
      // Custom domain OAuth flow: after auth, redirect to the handoff-generate
      // endpoint which creates a one-time token and redirects back to the
      // custom domain's /api/auth/oauth-handoff endpoint.
      signIn(provider, {
        callbackUrl: `/api/auth/oauth-handoff-generate?returnDomain=${encodeURIComponent(returnDomain)}`,
      });
    } else {
      // Standard rift.ge OAuth flow
      signIn(provider, { callbackUrl: '/dashboard' });
    }
  }, [provider, returnDomain]);

  return (
    <Card variant="elevated">
      <CardContent className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
        <span className="ml-3 text-sm text-gray">Redirecting to {provider}...</span>
      </CardContent>
    </Card>
  );
}

export default function OAuthRedirectPage() {
  return (
    <Suspense fallback={
      <Card variant="elevated">
        <CardContent className="flex items-center justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
        </CardContent>
      </Card>
    }>
      <OAuthRedirectContent />
    </Suspense>
  );
}
