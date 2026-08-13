import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import Link from 'next/link';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { generateToken, hashToken } from '@/lib/crypto';
import { SessionProvider } from 'next-auth/react';
import { Sidebar, Header } from '@/components/dashboard';
import { DashboardSearchProvider } from '@/components/dashboard/dashboard-search-context';
import { DomainLockGuard } from '@/components/dashboard/domain-lock-guard';
import { TermsGate } from '@/components/dashboard/terms-gate';
import { TimezoneCookie } from '@/components/timezone-cookie';

interface DashboardLayoutProps {
  children: React.ReactNode;
}

/**
 * Mint a one-time `oauth_handoff` token bound to (merchantId, memberId).
 *
 * Used by the layout to auto-route a team member who completed OAuth on
 * rift.ge directly to their merchant's custom domain. Lives outside the
 * component to keep `Date.now()` / `new Date()` out of the component
 * render body (would trip the react-hooks/purity rule).
 *
 * Returns the raw token on success, or null on DB failure — caller falls
 * back to a manual "click here" page.
 */
async function mintMemberHandoffToken(
  merchantId: string,
  memberId: string,
): Promise<string | null> {
  try {
    const rawToken = generateToken(32);
    const tokenHash = hashToken(rawToken);
    await prisma.verificationToken.create({
      data: {
        merchantId,
        memberId,
        token: tokenHash,
        type: 'oauth_handoff',
        expiresAt: new Date(Date.now() + 60 * 1000), // 60s
      },
    });
    return rawToken;
  } catch {
    return null;
  }
}

export default async function DashboardLayout({ children }: DashboardLayoutProps) {
  const session = await auth();

  if (!session || !session.user?.id) {
    redirect('/login');
  }

  // 2FA pending — OAuth user with 2FA enabled hasn't verified yet
  if (session.user.twoFactorPending) {
    redirect('/2fa');
  }

  // If on rift.ge and merchant has a verified custom domain,
  // restrict access to domain settings only (so they can fix domain issues).
  const reqHeaders = await headers();
  // Use x-merchant-domain (set by middleware from verified tenant lookup) to detect
  // custom domain requests. If absent, check host header for RIFT domains.
  // Never trust x-forwarded-host for security decisions — it's client-controllable
  // if the proxy doesn't strip it.
  const merchantDomainHeader = reqHeaders.get('x-merchant-domain');
  const hostHeader = reqHeaders.get('host') || '';
  const hostHostname = hostHeader.split(':')[0].toLowerCase();
  const isRiftDomain = !merchantDomainHeader
    && ['rift.ge', 'www.rift.ge', 'localhost'].includes(hostHostname);

  let domainLocked = false;
  let memberBlocked = false;
  let merchantDomain: string | null = null;

  const isOwner = !session.user?.memberId;

  // Merchant status + onboarding guard — applies to both owners and members.
  // PENDING_APPROVAL checked FIRST to prevent dead-end: member under a
  // PENDING_APPROVAL merchant would get sent to /onboarding but can't submit (403).
  const merchantCheck = await prisma.merchant.findUnique({
    where: { id: session.user!.id },
    select: {
      status: true,
      onboardedAt: true,
      verifiedAt: true,
      verificationLocked: true,
      verificationSessionId: true,
      verificationCompletedAt: true,
    },
  });

  if (!merchantCheck) {
    redirect('/login');
  }

  if (merchantCheck.status === 'PENDING_APPROVAL') {
    redirect('/pending-approval');
  }

  // Banner state for ACTIVE merchants still needing verification. We
  // don't redirect — the merchant retains dashboard access; invoice
  // creation is gated server-side. The banner tells them what to do
  // next based on where they are in the Identomat flow:
  //   - complete-profile: !locked (revoked or pre-redesign) → CTA to
  //                       /onboarding so the merchant can edit any
  //                       wrong fields before re-submitting. Re-
  //                       submission then sets locked=true and the
  //                       banner flips to 'ready-to-verify' next load.
  //   - ready-to-verify : locked + no Identomat session yet (just-
  //                       onboarded or just-resubmitted) → CTA to
  //                       /pending-approval so they can hit Start
  //                       Verification directly. No reason to detour
  //                       through /onboarding — they just confirmed
  //                       their profile.
  //   - in-progress     : locked + session in-flight → CTA to /pending-
  //                       approval. Continue Verification button there
  //                       goes through /begin which uses the data-
  //                       population heuristic to decide between
  //                       "re-open widget" and "go to polling page".
  //   - rejected        : !locked but completed (lock cleared on REJECTED)
  //                       → CTA to /pending-approval (which offers
  //                       Edit Profile + Retry)
  //   - pending-review  : locked + completed (MANUAL_CHECK) → no CTA,
  //                       admin must finalize
  const unverifiedBanner = ((): null
    | 'complete-profile'
    | 'ready-to-verify'
    | 'in-progress'
    | 'rejected'
    | 'pending-review' => {
    if (!isOwner) return null;
    if (merchantCheck.status !== 'ACTIVE') return null;
    if (merchantCheck.verifiedAt) return null;
    const locked = !!merchantCheck.verificationLocked;
    const completed = !!merchantCheck.verificationCompletedAt;
    const hasSession = !!merchantCheck.verificationSessionId
      && !merchantCheck.verificationSessionId.startsWith('_CLAIMING_');
    if (!locked && !completed) return 'complete-profile';
    if (!locked && completed) return 'rejected';
    // locked from here
    if (completed) return 'pending-review';
    return hasSession ? 'in-progress' : 'ready-to-verify';
  })();

  if (isOwner) {
    if (merchantCheck.status === 'PENDING_ONBOARDING' || !merchantCheck.onboardedAt) {
      redirect('/onboarding');
    }
  } else if (session.user?.memberId) {
    const memberCheck = await prisma.merchantMember.findFirst({
      where: { id: session.user.memberId, merchantId: session.user.id },
      select: { onboardedAt: true },
    });
    if (!memberCheck?.onboardedAt) {
      redirect('/onboarding');
    }
  }

  if (isRiftDomain) {
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user!.id },
      select: { customDomain: true, domainVerified: true },
    });
    if (merchant?.customDomain && merchant.domainVerified) {
      merchantDomain = merchant.customDomain;
      if (isOwner) {
        // Owner: lock to domain settings only (so they can fix domain issues)
        domainLocked = true;
      } else {
        // Members: block entirely — they must use the custom domain
        memberBlocked = true;
      }
    }
  }

  // Members with a verified custom domain cannot access from rift.ge.
  // Instead of showing a "click here" page, mint a handoff token server-side
  // and 303-redirect to the custom domain's oauth-handoff endpoint. This
  // closes the UX gap where a member completes OAuth on rift.ge directly
  // (callbackUrl=/dashboard, e.g. via a bookmarked rift.ge/login + Google
  // click) and lands on rift.ge with a valid-but-unusable session.
  //
  // Safety: the existing rift.ge JWT session is left in place. The handoff
  // creates a NEW session cookie on the merchant's custom domain (scoped
  // there). The rift.ge cookie remains scoped to rift.ge and never grants
  // dashboard access for a member with a verified domain (this very layout
  // check enforces that). Triggering the handoff again only repeats the
  // same flow — no loop, no privilege gain.
  if (memberBlocked && merchantDomain && session.user.memberId) {
    const handoffToken = await mintMemberHandoffToken(
      session.user.id,
      session.user.memberId,
    );
    // redirect() throws internally — must be called OUTSIDE any try/catch
    // around the token mint, otherwise the redirect signal gets swallowed.
    if (handoffToken) {
      redirect(`https://${merchantDomain}/api/auth/oauth-handoff?token=${handoffToken}`);
    }
    // Fall through to the manual "click here" page below if token-mint failed.
  }

  if (memberBlocked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
        <div className="max-w-md rounded-lg border border-red-200 bg-white p-8 text-center shadow-sm">
          <h2 className="mb-2 text-lg font-semibold text-gray-900">Access Restricted</h2>
          <p className="mb-4 text-sm text-gray-600">
            Your dashboard is available at your organization&apos;s domain. Please sign in there.
          </p>
          <a
            href={`https://${merchantDomain}/login`}
            className="inline-block rounded-lg bg-black px-6 py-2 text-sm font-medium text-white hover:bg-gray-800"
          >
            Go to {merchantDomain}
          </a>
        </div>
      </div>
    );
  }

  const content = domainLocked ? (
    <DomainLockGuard merchantDomain={merchantDomain!}>
      {children}
    </DomainLockGuard>
  ) : (
    children
  );

  // Domain-locked: no sidebar, no header — only the domain settings page with banner
  if (domainLocked) {
    return (
      <SessionProvider session={session}>
        <div className="min-h-screen bg-gray-light">
          <div className="max-w-3xl mx-auto py-8 px-6">
            {content}
          </div>
        </div>
      </SessionProvider>
    );
  }

  return (
    <SessionProvider session={session}>
      <TimezoneCookie />
      <DashboardSearchProvider>
      {/* TermsGate is rendered as a sibling of the main layout — it
          self-resolves visibility by polling /api/merchants/terms/current
          and stays mounted (returns null) when no acceptance is needed. */}
      <TermsGate />
      <div className="flex min-h-screen bg-gray-light">
        <Sidebar />
        <div className="flex-1 flex flex-col">
          <Header />
          {/* Unverified-merchant banner. Shown only for ACTIVE owners
              whose verifiedAt is null. Five distinct states; the active
              CTA always points at /pending-approval where the actual
              Start / Continue / Retry buttons live (avoids duplicating
              the Identomat-call client component in the layout). */}
          {unverifiedBanner === 'complete-profile' && (
            <div className="bg-red-50 border-b border-red-200 px-6 py-3 text-sm text-red-900 flex items-center justify-between">
              <span>
                <strong>Account verification required.</strong>{' '}
                Review your profile and submit for verification to enable invoice creation.
              </span>
              <Link
                href="/onboarding"
                className="inline-flex items-center px-3 py-1 bg-red-600 text-white text-xs font-medium rounded hover:bg-red-700 whitespace-nowrap"
              >
                Complete Profile
              </Link>
            </div>
          )}
          {unverifiedBanner === 'ready-to-verify' && (
            <div className="bg-red-50 border-b border-red-200 px-6 py-3 text-sm text-red-900 flex items-center justify-between">
              <span>
                <strong>Identity verification required.</strong>{' '}
                Profile submitted. Complete identity verification to enable invoice creation.
              </span>
              <Link
                href="/pending-approval"
                className="inline-flex items-center px-3 py-1 bg-red-600 text-white text-xs font-medium rounded hover:bg-red-700 whitespace-nowrap"
              >
                Start Verification
              </Link>
            </div>
          )}
          {unverifiedBanner === 'in-progress' && (
            <div className="bg-amber-50 border-b border-amber-200 px-6 py-3 text-sm text-amber-900 flex items-center justify-between">
              <span>
                <strong>Verification in progress.</strong>{' '}
                You started identity verification — continue where you left off.
              </span>
              <Link
                href="/pending-approval"
                className="inline-flex items-center px-3 py-1 bg-amber-600 text-white text-xs font-medium rounded hover:bg-amber-700 whitespace-nowrap"
              >
                Continue Verification
              </Link>
            </div>
          )}
          {unverifiedBanner === 'rejected' && (
            <div className="bg-red-50 border-b border-red-200 px-6 py-3 text-sm text-red-900 flex items-center justify-between">
              <span>
                <strong>Verification failed.</strong>{' '}
                Review your information and try again.
              </span>
              <Link
                href="/pending-approval"
                className="inline-flex items-center px-3 py-1 bg-red-600 text-white text-xs font-medium rounded hover:bg-red-700 whitespace-nowrap"
              >
                Retry
              </Link>
            </div>
          )}
          {unverifiedBanner === 'pending-review' && (
            <div className="bg-amber-50 border-b border-amber-200 px-6 py-3 text-sm text-amber-900">
              <strong>Under review.</strong>{' '}
              Your verification needs manual review. We&apos;ll email you when complete.
            </div>
          )}
          <main className="flex-1 p-6">
            {content}
          </main>
        </div>
      </div>
      </DashboardSearchProvider>
    </SessionProvider>
  );
}
