/**
 * POST /api/agent/cosign/approvals/[id]/ack
 *
 * Agent only (bearer auth). Marks an approved cosign as acknowledged.
 * Idempotent: re-acking an already-acked approval returns success.
 *
 * Body: { dismiss?: boolean } — if true, just removes from pending list (no email).
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { RAIL_TO_CURRENCY, railsForCurrency, providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const approval = await prisma.cosignApproval.findUnique({ where: { id } });
  if (!approval || approval.merchantId !== agentAuth.merchantId) {
    return NextResponse.json({ error: 'Approval not found' }, { status: 404 });
  }

  if (approval.status !== 'APPROVED') {
    return NextResponse.json({ error: 'Approval not in APPROVED state' }, { status: 400 });
  }

  let isDismiss = false;
  try {
    const body = await request.json();
    isDismiss = !!body?.dismiss;
  } catch {
    // No body = regular ACK
  }

  // Idempotent: already acked is fine
  if (!approval.ackedAt) {
    // Mirror enclave-side fiat allowlist mutations into the RIFT display
    // table inside the same transaction as the ACK transition. If any
    // mirror step fails, the ACK rolls back too — agent will retry on the
    // next /cosign-pending poll. This avoids drift between the enclave's
    // sealed truth and the dashboard mirror.
    //
    // Only runs on real ACKs, not dismissals. Last-4 only — full IBAN
    // never crosses into RIFT's database.
    await prisma.$transaction(async (tx) => {
      await tx.cosignApproval.update({
        where: { id },
        data: { ackedAt: new Date() },
      });

      if (!isDismiss) {
        const params = (approval.params ?? {}) as Record<string, unknown>;
        switch (approval.action) {
          case 'add_fiat_beneficiary': {
            const benefId = String(params.id ?? '');
            if (!benefId) break;
            const ibanRaw = String(params.iban ?? '').toUpperCase();
            const tinRaw = params.tin ? String(params.tin) : null;
            const benefData = {
              rail: String(params.rail ?? ''),
              ibanLast4: ibanRaw.length >= 4 ? ibanRaw.slice(-4) : ibanRaw,
              beneficiaryFirst: params.beneficiary_first ? String(params.beneficiary_first) : null,
              beneficiaryLast: params.beneficiary_last ? String(params.beneficiary_last) : null,
              tinLast4: tinRaw && tinRaw.length >= 4 ? tinRaw.slice(-4) : tinRaw,
              nickname: params.nickname ? String(params.nickname) : null,
              dailyCap: params.daily_cap ? (params.daily_cap as string) : null,
              perTxCap: params.per_tx_cap ? (params.per_tx_cap as string) : null,
              lastCosignApprovalId: id,
            };
            // updateMany scoped by (id, merchantId) — refuses to touch
            // rows owned by other tenants even if a malicious agent
            // crafted an id collision against another merchant.
            // Falls through to create when the row doesn't exist.
            const updated = await tx.merchantBeneficiary.updateMany({
              where: { id: benefId, merchantId: agentAuth.merchantId },
              data: { ...benefData, lastEditedAt: new Date() },
            });
            if (updated.count === 0) {
              // First-on-currency auto-default: per-CURRENCY semantics
              // (not per-rail). If the merchant has no existing default
              // across all rails serving this currency, set this one as
              // default. Without the cross-rail check, two rails on the
              // same currency would race against the per-currency
              // partial unique index — DB saves us, but logic should
              // match the index.
              const targetCurrency = RAIL_TO_CURRENCY[benefData.rail];
              const sameCurrencyRails = targetCurrency
                ? railsForCurrency(targetCurrency)
                : [benefData.rail];
              const existingDefault = await tx.merchantBeneficiary.findFirst({
                where: {
                  merchantId: agentAuth.merchantId,
                  rail: { in: sameCurrencyRails },
                  isDefaultForRail: true,
                },
                select: { id: true },
              });
              const isDefaultForRail = !existingDefault;
              try {
                await tx.merchantBeneficiary.create({
                  data: { id: benefId, merchantId: agentAuth.merchantId, ...benefData, isDefaultForRail },
                });
              } catch (e) {
                const code = (e as { code?: string })?.code;
                const target = (e as { meta?: { target?: string[] | string } })?.meta?.target;
                const targetStr = Array.isArray(target) ? target.join(',') : (target ?? '');
                // P2002 from the partial unique index on (merchantId, rail)
                // WHERE isDefaultForRail=true happens when a concurrent ACK
                // for a different beneficiary on the same rail already
                // claimed the default slot between our findFirst and
                // create. Retry the create with isDefaultForRail=false —
                // the other ACK already covered the auto-default.
                if (code === 'P2002' && targetStr.includes('default')) {
                  await tx.merchantBeneficiary.create({
                    data: { id: benefId, merchantId: agentAuth.merchantId, ...benefData, isDefaultForRail: false },
                  });
                  break;
                }
                // Other P2002 (likely id collision under a DIFFERENT
                // merchantId): cross-tenant collision. Silently skip the
                // mirror — the enclave is the canonical allowlist.
                if (code === 'P2002') {
                  console.warn('[cosign-ack] add_fiat_beneficiary cross-tenant id collision, skipping mirror', { benefId, merchantId: agentAuth.merchantId });
                  break;
                }
                throw e;
              }
            }
            break;
          }
          case 'edit_fiat_beneficiary': {
            const benefId = String(params.id ?? '');
            if (!benefId) break;
            const ibanRaw = String(params.iban ?? '').toUpperCase();
            const tinRaw = params.tin ? String(params.tin) : null;
            // Update by composite (id + merchantId) — refuses cross-tenant
            // even if a malicious agent somehow forged an id, because the
            // FK + index requires merchant ownership.
            await tx.merchantBeneficiary.updateMany({
              where: { id: benefId, merchantId: agentAuth.merchantId },
              data: {
                rail: String(params.rail ?? ''),
                ibanLast4: ibanRaw.length >= 4 ? ibanRaw.slice(-4) : ibanRaw,
                beneficiaryFirst: params.beneficiary_first ? String(params.beneficiary_first) : null,
                beneficiaryLast: params.beneficiary_last ? String(params.beneficiary_last) : null,
                tinLast4: tinRaw && tinRaw.length >= 4 ? tinRaw.slice(-4) : tinRaw,
                nickname: params.nickname ? String(params.nickname) : null,
                dailyCap: params.daily_cap ? params.daily_cap as string : null,
                perTxCap: params.per_tx_cap ? params.per_tx_cap as string : null,
                lastEditedAt: new Date(),
                lastCosignApprovalId: id,
              },
            });
            break;
          }
          case 'remove_fiat_beneficiary': {
            const benefId = String(params.id ?? '');
            if (!benefId) break;
            // Capture rail + default flag before delete so we can hand
            // off the default to a sibling on the same rail.
            const removed = await tx.merchantBeneficiary.findFirst({
              where: { id: benefId, merchantId: agentAuth.merchantId },
              select: { rail: true, isDefaultForRail: true },
            });
            await tx.merchantBeneficiary.deleteMany({
              where: { id: benefId, merchantId: agentAuth.merchantId },
            });
            if (removed?.isDefaultForRail) {
              // Promote the longest-tenured sibling on the same CURRENCY
              // (not rail) to default. With per-currency semantics, all
              // rails on a currency share a default — removing it should
              // fall back to a beneficiary on any sibling rail, not leave
              // the currency without a default.
              const removedCurrency = RAIL_TO_CURRENCY[removed.rail];
              const heirRails = removedCurrency
                ? railsForCurrency(removedCurrency)
                : [removed.rail];
              const heir = await tx.merchantBeneficiary.findFirst({
                where: {
                  merchantId: agentAuth.merchantId,
                  rail: { in: heirRails },
                },
                orderBy: { registeredAt: 'asc' },
                select: { id: true },
              });
              if (heir) {
                await tx.merchantBeneficiary.update({
                  where: { id: heir.id },
                  data: { isDefaultForRail: true },
                });
              }
            }
            break;
          }
          case 'set_bank_transfer_enabled': {
            const provider = String(params.provider ?? '').trim().toLowerCase();
            const enabled = !!params.enabled;
            if (!provider) break;
            // Match the bank-transfer-mirror gate (audit): never persist a
            // truthy bank-transfer flag for a provider without a fiat-withdraw
            // API. Disabling (enabled=false) is always allowed.
            if (enabled && !providerSupportsBankTransfer(provider)) break;
            // Lock the merchant row before reading so two concurrent
            // ACKs (different providers, same merchant) serialize on
            // the JSON read-modify-write. Default Postgres isolation
            // (READ COMMITTED) does NOT prevent lost updates on JSON
            // RMW — without the lock, both ACKs could read the same
            // map and last-writer-wins clobbers the first key.
            await tx.$queryRaw`SELECT id FROM "Merchant" WHERE id = ${agentAuth.merchantId} FOR UPDATE`;
            const merchant = await tx.merchant.findUnique({
              where: { id: agentAuth.merchantId },
              select: { bankTransferEnabled: true },
            });
            const map = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;
            map[provider] = enabled;
            await tx.merchant.update({
              where: { id: agentAuth.merchantId },
              data: { bankTransferEnabled: map },
            });
            break;
          }
          // Default: no mirror — existing actions (set_policy, add_allowlist,
          // toggle_conversion, register_deposit_addresses, etc.) had their
          // mirror logic elsewhere and don't need a hook here.
        }
      }
    });

    // Audit log — record that the agent consumed this approved cosign
    await prisma.auditLog.create({
      data: {
        merchantId: agentAuth.merchantId,
        action: isDismiss ? 'agent.cosign_dismissed' : 'agent.cosign_executed',
        entityType: 'CosignApproval',
        entityId: id,
        details: JSON.parse(JSON.stringify({
          configAction: approval.action,
          params: approval.params,
          dismissed: isDismiss,
        })),
      },
    }).catch(() => {});

    // Only send email for real completions, not dismissals
    if (!isDismiss) {
      const merchant = await prisma.merchant.findUnique({
        where: { id: agentAuth.merchantId },
        select: { email: true },
      });
      if (merchant?.email) {
        import('@/lib/email').then(({ sendCosignApprovalEmail }) => {
          sendCosignApprovalEmail(
            merchant.email,
            approval.action,
            (approval.params ?? {}) as Record<string, unknown>,
          ).catch(() => {});
        }).catch(() => {});
      }
    }
  }

  return NextResponse.json({ success: true });
}
