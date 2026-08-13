import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import Link from 'next/link';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { MerchantStatus } from '@prisma/client';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { PendingApprovalLogoutButton } from './logout-button';
import { StartVerificationButton } from './start-verification-button';

/**
 * Pending-approval landing page — shown to a merchant whose KYB/KYC
 * profile has been submitted but not yet verified.
 *
 * The page surfaces one of two CTAs depending on Identomat session state:
 *   - No session yet → "Start Verification" (POST /api/merchants/verification/begin)
 *   - In-flight session (sessionId set, completedAt null, submitted < 30 min ago)
 *     → "Continue Verification" (resumes the same widget URL)
 *   - Completed but pending admin (MANUAL_CHECK) → informational only
 *
 * Server-side guards:
 *   - Unauthenticated → /login
 *   - Onboarding incomplete → /onboarding
 *   - Already ACTIVE → /dashboard (settings banner handles unverified ACTIVE case)
 *   - SUSPENDED → /login
 */
export default async function PendingApprovalPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');

  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: {
      status: true,
      verifiedAt: true,
      verificationLocked: true,
      verificationSessionId: true,
      verificationSubmittedAt: true,
      verificationCompletedAt: true,
      // Used by the custom-domain guard below. Same pattern as the
      // dashboard layout: merchants with a verified custom domain
      // must do everything (including verification) on that domain,
      // because /begin and /check-result run requireAuth which
      // fires DOMAIN_LOCKED for rift.ge requests under a custom-
      // domain merchant. Without this guard the user gets a working
      // /pending-approval page but every action 403s — confusing.
      customDomain: true,
      domainVerified: true,
    },
  });
  if (!merchant) redirect('/login');

  // Custom-domain guard: if the merchant has a verified custom domain
  // and the request is hitting rift.ge, send the user to their domain
  // before showing this page. Same auth check rule as the dashboard.
  // Detection mirrors the dashboard layout: use x-merchant-domain
  // (set by middleware on custom-domain requests) as the canonical
  // signal — `host` is fine for the rift.ge case but the inbound
  // header should be treated as non-authoritative for hostname.
  const reqHeaders = await headers();
  const merchantDomainHeader = reqHeaders.get('x-merchant-domain');
  const hostHostname = (reqHeaders.get('host') || '').split(':')[0].toLowerCase();
  const isOnRiftDomain = !merchantDomainHeader
    && ['rift.ge', 'www.rift.ge', 'localhost'].includes(hostHostname);
  if (isOnRiftDomain && merchant.customDomain && merchant.domainVerified) {
    redirect(`https://${merchant.customDomain}/pending-approval`);
  }

  if (
    merchant.status === MerchantStatus.PENDING_VERIFICATION ||
    merchant.status === MerchantStatus.PENDING_ONBOARDING
  ) {
    redirect('/onboarding');
  }
  // ACTIVE merchants: only redirect to /dashboard if they're already
  // verified. ACTIVE-but-unverified merchants (existing accounts pre-
  // redesign, or post-revoke) legitimately need this page — it's where
  // the Start Verification CTA lives. Sending them to /dashboard would
  // hide that CTA behind a banner that the dashboard layout renders
  // separately, which gave bad UX in earlier testing.
  if (merchant.status === MerchantStatus.ACTIVE && merchant.verifiedAt) {
    redirect('/dashboard');
  }
  if (merchant.status === MerchantStatus.SUSPENDED) redirect('/login');

  // Distinguish the three post-Identomat states. /check-result clears
  // `verificationLocked` only for REJECTED (lets the merchant edit
  // /onboarding + resubmit). MANUAL_CHECK keeps the lock until an
  // admin acts. APPROVED would have redirected to /dashboard above.
  const completed = !!merchant.verificationCompletedAt;
  const locked = !!merchant.verificationLocked;
  const hasRealSession =
    !!merchant.verificationSessionId
    && !merchant.verificationSessionId.startsWith('_CLAIMING_');
  const isRejected = completed && !merchant.verifiedAt && !locked;
  const isManualCheck = completed && !merchant.verifiedAt && locked;
  const hasInFlight = hasRealSession && !completed;

  return (
    <Card variant="elevated">
      <CardHeader>
        <div className="flex justify-center mb-2">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="48"
            height="48"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-gray"
          >
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
        </div>
        <CardTitle className="text-2xl font-serif text-center">
          {isRejected ? 'Verification Failed' : isManualCheck ? 'Under Review' : 'One More Step'}
        </CardTitle>
        <CardDescription className="text-center">
          {isRejected ? (
            <>Identity verification did not pass. Review your information and try again.</>
          ) : isManualCheck ? (
            <>Your verification needs manual review. We&apos;ll email you when complete — most decisions land within one business day.</>
          ) : hasInFlight ? (
            <>You&apos;ve started verification. Continue where you left off, or check the status.</>
          ) : (
            <>Complete identity verification to activate your account. Takes about 5 minutes.</>
          )}
        </CardDescription>
      </CardHeader>

      <CardContent>
        <div className="space-y-3">
          {/* MANUAL_CHECK: nothing for the merchant to do — admin will decide. */}
          {/* REJECTED: offer both "Edit Profile" and "Try Again" so the
              merchant can pick the right path (wrong data → edit; bad
              ID photo → retry). */}
          {isRejected && (
            <div className="flex flex-col sm:flex-row gap-2">
              <Link
                href="/onboarding"
                className="flex-1 inline-flex items-center justify-center px-4 py-2 bg-white border border-gray-light text-black text-sm font-medium rounded-lg hover:bg-gray-50"
              >
                Edit Profile
              </Link>
              <div className="flex-1">
                <StartVerificationButton resume={false} />
              </div>
            </div>
          )}
          {/* PENDING_APPROVAL with no terminal result yet — start or continue.
              Also expose Edit Profile when the profile is editable (i.e. no
              Identomat session in-flight). Without this link, a merchant who
              arrives here directly (bookmark / dashboard CTA / post-reset
              redirect) has no path back to /onboarding before starting
              verification — they'd be forced to verify with whatever data
              is currently on file. The Identomat KYC/KYB UX confusion that
              tripped a typo in the first prod test surfaced exactly this
              gap. Hide Edit during an in-flight session so the merchant
              doesn't abandon a paid Identomat session by accident. */}
          {!isRejected && !isManualCheck && !hasInFlight && !locked && (
            <div className="flex flex-col sm:flex-row gap-2">
              <Link
                href="/onboarding"
                className="flex-1 inline-flex items-center justify-center px-4 py-2 bg-white border border-gray-light text-black text-sm font-medium rounded-lg hover:bg-gray-50"
              >
                Edit Profile
              </Link>
              <div className="flex-1">
                <StartVerificationButton resume={false} />
              </div>
            </div>
          )}
          {/* hasInFlight: show "Continue Verification". /begin's pre-check
              decides whether that re-opens Identomat (genuinely mid-widget)
              or redirects to /verification/return (terminal at Identomat OR
              user has submitted — data-population heuristic). The polling
              page is the actual waiting UI when submission is mid-review. */}
          {!isRejected && !isManualCheck && (hasInFlight || locked) && (
            <StartVerificationButton resume={hasInFlight} />
          )}
          <div className="text-center">
            <PendingApprovalLogoutButton />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
