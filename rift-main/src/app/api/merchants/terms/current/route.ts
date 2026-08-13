import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/permissions';
import { isOwner } from '@/lib/permissions';
import { getMerchantTermsStatus } from '@/lib/terms';

/**
 * GET /api/merchants/terms/current
 *
 * Returns the active T&C version + this merchant's acceptance state.
 * Powers the dashboard gate modal — the layout polls this on mount,
 * and any time it needs to decide whether to block.
 *
 * Owner-only: members don't accept on behalf of the merchant entity,
 * so for a member-session this returns `needsAcceptance: false` (the
 * owner is the legal signatory).
 */
export async function GET() {
  const { error, session } = await requireAuth();
  if (error) return error;

  // Members never see the gate. The acceptance is the merchant-entity
  // signature, recorded by the owner. Returning `needsAcceptance:false`
  // for members short-circuits the dashboard modal without leaking
  // whether the OWNER has accepted (we still ship `activeTerms` so the
  // member could view the doc if we ever surface it).
  if (!isOwner(session)) {
    return NextResponse.json({
      activeTerms: null,
      acceptance: null,
      needsAcceptance: false,
      isOwner: false,
    });
  }

  const status = await getMerchantTermsStatus(session.user.id);
  return NextResponse.json({
    ...status,
    // Convert dates → ISO strings for stable JSON.
    activeTerms: status.activeTerms
      ? {
          ...status.activeTerms,
          publishedAt: status.activeTerms.publishedAt?.toISOString() ?? null,
        }
      : null,
    acceptance: status.acceptance
      ? {
          ...status.acceptance,
          acceptedAt: status.acceptance.acceptedAt.toISOString(),
        }
      : null,
    isOwner: true,
  });
}
