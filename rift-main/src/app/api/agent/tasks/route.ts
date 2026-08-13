import { NextRequest, NextResponse } from 'next/server';
import { Decimal } from 'decimal.js';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { getExchangeTargetAssetForProvider } from '@/lib/vasp/types';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { acquireOrRenewAgentMutex } from '@/lib/agent-mutex';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { recoverTaskId } from '@/lib/recover-task-id';
import { checkGrossWithinRail } from '@/lib/whitebit-rail-fees';
import { createNotification } from '@/services/notification';

// Token contract addresses (mainnet) — must match src/lib/alchemy.ts
const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ETHEREUM: {
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  },
  POLYGON: {
    USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    USDT: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
  },
  TRON: {
    USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
    USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  },
};

/**
 * GET /api/agent/tasks
 *
 * Returns pending forward and refund tasks for the merchant's DeFi Tracker.
 *
 * Forward tasks: Accepted payments on EXCHANGE/FIAT invoices that haven't been forwarded yet.
 *   The agent is responsible for creating the VASP deposit address, forwarding funds,
 *   and approving the conversion. RIFT server never holds VASP API credentials.
 * Refund tasks:  Refunds in pending status.
 */
export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Separate rate limit buckets: internal (background pollers) vs UI-proxied calls
  const isInternal = request.headers.get('x-agent-source') === 'internal';
  const limiter = isInternal ? rateLimiters.agentInternal : rateLimiters.agentPoll;
  const rateLimit = await checkRateLimit(limiter, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { merchantId, keyId } = agentAuth;

  // Block task polling if there's a pending PCR0 change awaiting merchant approval.
  // Without this, an agent with a new (unapproved) enclave could still operate
  // because xpubs were already registered from a previous session.
  const pcr0Check = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { pendingEnclavePcr0: true },
  });
  if (pcr0Check?.pendingEnclavePcr0) {
    return NextResponse.json({
      tasks: [], forwardCount: 0, refundCount: 0,
      blocked: true, blockedReason: 'pcr0_approval_required',
    });
  }

  const now = new Date();
  const leaseMs = 5 * 60_000; // 5 minutes
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const maxClaimsPerPoll = 10;

  // Rollout guard: once ANY new-version agent has connected (set activeAgentInstanceId),
  // block old agents that don't send the instance header.
  if (!agentAuth.instanceId) {
    const merchant = await prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { activeAgentInstanceId: true },
    });
    if (merchant?.activeAgentInstanceId) {
      return NextResponse.json({
        tasks: [], forwardCount: 0, refundCount: 0,
        blocked: true, blockedReason: 'upgrade_required',
      });
    }
  }

  // Atomic CAS mutex — the HARD gate. Both agents may pass a read-check simultaneously
  // (TOCTOU), so we use an atomic updateMany as the single serialization point.
  if (agentAuth.instanceId) {
    const acquired = await acquireOrRenewAgentMutex(
      merchantId, agentAuth.keyId, agentAuth.instanceId,
    );
    if (!acquired) {
      return NextResponse.json({
        tasks: [], forwardCount: 0, refundCount: 0,
        blocked: true, blockedReason: 'another_agent_active',
      });
    }
  }

  // Lease/claim tasks server-side to prevent double execution across agents.
  // Claims are best-effort: we claim up to N tasks per poll, then return only claimed tasks.
  const { claimedInvoices, claimedRefunds, claimedExtras } = await prisma.$transaction(async (tx) => {
    // Claim eligible invoices for forward tasks.
    // Require PAID status only — OVERPAID invoices need merchant decision first.
    // Late payment defense-in-depth: no undecided late payments.
    const candidateInvoices = await tx.invoice.findMany({
      where: {
        merchantId,
        settlementType: { in: ['EXCHANGE', 'FIAT'] },
        status: 'PAID',
        vaspStatus: null,
        vaspProviderId: { not: null },
        // Defense-in-depth: customer_choice invoices that never got picked have
        // null crypto fields. status='PAID' implies pick happened, but filter
        // explicitly so a malformed row never reaches the forward pipeline.
        cryptoAsset: { not: null },
        network: { not: null },
        depositAddress: { not: null },
        OR: [
          { agentForwardClaimExpiresAt: null },
          { agentForwardClaimExpiresAt: { lt: now } },
        ],
        payments: {
          none: { isLatePayment: true, latePaymentAction: null, status: 'ACCEPTED' },
          some: { status: 'ACCEPTED', isExtraPayment: false },
        },
        // Hold the forward while ANY counted (non-extra) payment is still
        // confirming. An invoice can go PAID from the aggregate of several
        // deposits (e.g. 10 + 1.41 top-up); the forward amount is the sum of
        // ACCEPTED payments only, so claiming while one deposit is still
        // DETECTED/CONFIRMING forwards a partial amount and strands the rest
        // at the deposit address (vaspStatus is set on completion, so no
        // second forward is ever emitted). Payments arriving after PAID are
        // isExtraPayment=true and don't block — they have their own flow.
        AND: [
          {
            payments: {
              none: {
                status: { in: ['DETECTED', 'CONFIRMING'] },
                isExtraPayment: false,
              },
            },
          },
        ],
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: maxClaimsPerPoll,
    });

    for (const inv of candidateInvoices) {
      // Atomic claim (only succeeds if still unclaimed/expired)
      await tx.invoice.updateMany({
        where: {
          id: inv.id,
          OR: [
            { agentForwardClaimExpiresAt: null },
            { agentForwardClaimExpiresAt: { lt: now } },
          ],
          vaspStatus: null,
        },
        data: {
          agentForwardClaimKeyId: keyId,
          agentForwardClaimInstanceId: agentAuth.instanceId,
          agentForwardClaimedAt: now,
          agentForwardClaimExpiresAt: leaseExpiresAt,
        },
      });
    }

    // Claim eligible refunds.
    // Asset-mismatch refunds are created immediately on detection (before the
    // payment confirms on-chain). Require the payment to be fully confirmed
    // (confirmedAt set by confirmation worker) so the agent doesn't try to
    // refund before funds are settled on-chain.
    // Fallback: if refund is >5 min old, serve it anyway (confirmation worker
    // may have failed, and balance should be available by then).
    const fiveMinAgo = new Date(now.getTime() - 300_000);
    const candidates = await tx.refund.findMany({
      where: {
        status: 'pending',
        payment: {
          invoice: {
            merchantId,
            // Refunds only exist for invoices that received an on-chain
            // payment, so these fields are always populated. Filter
            // explicitly as defense-in-depth against pre-pick rows.
            cryptoAsset: { not: null },
            network: { not: null },
            depositAddress: { not: null },
          },
        },
        AND: [
          // Lease: unclaimed or expired
          {
            OR: [
              { agentClaimExpiresAt: null },
              { agentClaimExpiresAt: { lt: now } },
            ],
          },
          // Settlement gate: payment fully confirmed OR refund old enough as fallback
          {
            OR: [
              { payment: { confirmedAt: { not: null } } },
              { createdAt: { lt: fiveMinAgo } },
            ],
          },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: maxClaimsPerPoll,
    });

    for (const r of candidates) {
      await tx.refund.updateMany({
        where: {
          id: r.id,
          status: 'pending',
          OR: [
            { agentClaimExpiresAt: null },
            { agentClaimExpiresAt: { lt: now } },
          ],
        },
        data: {
          agentClaimKeyId: keyId,
          agentClaimInstanceId: agentAuth.instanceId,
          agentClaimedAt: now,
          agentClaimExpiresAt: leaseExpiresAt,
        },
      });
    }

    const claimedInvoices = await tx.invoice.findMany({
      where: {
        merchantId,
        vaspStatus: null,
        agentForwardClaimKeyId: keyId,
        ...(agentAuth.instanceId ? { agentForwardClaimInstanceId: agentAuth.instanceId } : {}),
        agentForwardClaimExpiresAt: { gt: now },
      },
      select: {
        id: true,
        cryptoAsset: true,
        cryptoAmount: true,
        network: true,
        depositAddress: true,
        derivationIndex: true,
        agentForwardTxHash: true,
        exchangeRate: true,
        hop1Rate: true,
        hop2Rate: true,
        settlementType: true,
        fiatCurrency: true,
        targetAsset: true,
        overpaymentAction: true,
        vaspProviderId: true,
        vaspProvider: { select: { name: true } },
        payments: {
          where: { status: 'ACCEPTED', isExtraPayment: false },
          orderBy: { detectedAt: 'asc' },
          select: {
            id: true,
            amount: true,
            asset: true,
            detectedAt: true,
          },
        },
      },
      orderBy: { agentForwardClaimedAt: 'asc' },
    });

    const claimedRefunds = await tx.refund.findMany({
      where: {
        status: 'pending',
        payment: { invoice: { merchantId } },
        agentClaimKeyId: keyId,
        ...(agentAuth.instanceId ? { agentClaimInstanceId: agentAuth.instanceId } : {}),
        agentClaimExpiresAt: { gt: now },
      },
      include: {
        payment: {
          include: {
            invoice: {
              select: {
                id: true,
                cryptoAsset: true,
                network: true,
                depositAddress: true,
                derivationIndex: true,
              },
            },
          },
        },
      },
      orderBy: { agentClaimedAt: 'asc' },
    });

    // Claim eligible extra payment forward tasks.
    // Extra payments with action='keep', confirmed, not yet forwarded.
    const candidateExtras = await tx.payment.findMany({
      where: {
        invoice: { merchantId },
        isExtraPayment: true,
        extraPaymentAction: 'keep',
        status: 'ACCEPTED',
        extraForwardTxHash: null,
        OR: [
          { extraForwardClaimExpiresAt: null },
          { extraForwardClaimExpiresAt: { lt: now } },
        ],
      },
      select: { id: true },
      orderBy: { detectedAt: 'asc' },
      take: maxClaimsPerPoll,
    });

    for (const ep of candidateExtras) {
      await tx.payment.updateMany({
        where: {
          id: ep.id,
          extraForwardTxHash: null,
          OR: [
            { extraForwardClaimExpiresAt: null },
            { extraForwardClaimExpiresAt: { lt: now } },
          ],
        },
        data: {
          extraForwardClaimKeyId: keyId,
          extraForwardClaimInstanceId: agentAuth.instanceId,
          extraForwardClaimExpiresAt: leaseExpiresAt,
        },
      });
    }

    const claimedExtras = await tx.payment.findMany({
      where: {
        invoice: { merchantId },
        isExtraPayment: true,
        extraPaymentAction: 'keep',
        status: 'ACCEPTED',
        extraForwardTxHash: null,
        extraForwardClaimKeyId: keyId,
        ...(agentAuth.instanceId ? { extraForwardClaimInstanceId: agentAuth.instanceId } : {}),
        extraForwardClaimExpiresAt: { gt: now },
      },
      include: {
        invoice: {
          select: {
            id: true,
            cryptoAsset: true,
            network: true,
            depositAddress: true,
            derivationIndex: true,
            settlementType: true,
            fiatCurrency: true,
            targetAsset: true,
            vaspProviderId: true,
            vaspProvider: { select: { name: true } },
          },
        },
      },
      orderBy: { detectedAt: 'asc' },
    });

    return { claimedInvoices, claimedRefunds, claimedExtras };
  });

  // ─── Auto-IBAN payout (M4): fiat-withdraw tasks ────────────────────
  // Two states the agent acts on, both surfaced as 'fiat-withdraw' tasks:
  //   1. `fiatWithdrawStatus = null` → INITIAL dispatch. Agent generates
  //      uniqueId, calls request_fiat_withdraw on the enclave, POSTs
  //      to WhiteBIT, reports back via /complete with new status.
  //   2. `fiatWithdrawStatus = 'DISPATCHED'` → POLL history. Agent calls
  //      pollFiatWithdrawStatus(uniqueId) and reports any terminal
  //      transition (SETTLED / REVERTED / FAILED) via /complete.
  //
  // Eligibility for INITIAL dispatch:
  //   - vaspStatus = COMPLETED (conversion done, fiat in main account)
  //   - targetBeneficiaryId is set (merchant chose a bank account)
  //   - fiatWithdrawStatus is null (not yet dispatched)
  //   - merchant's bank_transfer_enabled[provider] is true (cosign-gated)
  //
  // No lease columns — atomic claim via UPDATE WHERE fiatWithdrawStatus IS
  // NULL, which transitions to QUEUED. If the agent crashes before
  // submitting, a follow-up sweep can reset stuck QUEUED rows (separate
  // worker, not this endpoint).
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { bankTransferEnabled: true },
  });
  const bankTransferMap = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;

  // INITIAL dispatch candidates.
  // Require fiatAmountSettled (chain-verified post-conversion amount). If
  // null the conversion isn't fully accounted for yet — sending the
  // merchant-quoted fiatAmount would tell the agent a guess. Wait for the
  // chain-verification path to populate the settled amount before
  // dispatching the withdraw.
  const dispatchInvoices = await prisma.invoice.findMany({
    where: {
      merchantId,
      vaspStatus: 'COMPLETED',
      targetBeneficiaryId: { not: null },
      fiatWithdrawStatus: null,
      // Guard against zero/negative settled amounts. WhiteBIT would reject
      // a zero-amount withdraw anyway, but we don't want to even attempt it
      // and pollute fiatWithdrawError state. Pre-pick invoices and
      // mid-conversion rows are already excluded by the null check.
      fiatAmountSettled: { not: null, gt: 0 },
    },
    select: {
      id: true,
      targetBeneficiaryId: true,
      fiatAmountSettled: true,
      fiatCurrency: true,
      vaspProvider: { select: { name: true } },
    },
    orderBy: { updatedAt: 'asc' },
    take: 10,
  });

  // Filter to providers whose bank-transfer toggle is on, and whose
  // pinned beneficiary still exists. If the merchant deleted the
  // beneficiary after invoice creation, no auto-withdraw is
  // dispatched — funds stay at the exchange for manual handling.
  const eligibleBeneficiaryIds = dispatchInvoices
    .map((i) => i.targetBeneficiaryId)
    .filter((x): x is string => !!x);
  const beneficiaryRows = eligibleBeneficiaryIds.length
    ? await prisma.merchantBeneficiary.findMany({
        where: { id: { in: eligibleBeneficiaryIds }, merchantId },
        select: { id: true, rail: true },
      })
    : [];
  const beneficiaryById = new Map(beneficiaryRows.map((b) => [b.id, b]));

  const fiatWithdrawDispatchTasks = [];
  for (const inv of dispatchInvoices) {
    if (!inv.targetBeneficiaryId) continue;
    const provider = inv.vaspProvider?.name?.toLowerCase() ?? 'whitebit';
    if (!bankTransferMap[provider]) continue;
    const beneficiary = beneficiaryById.get(inv.targetBeneficiaryId);
    if (!beneficiary) {
      // Beneficiary was deleted after invoice creation. Previously this
      // silently `continue`d forever — converted funds sat at the exchange
      // with zero merchant visibility. Mark FAILED once (excluded from
      // future polls) and alert, mirroring the rail-bounds path below.
      const marked = await prisma.invoice.updateMany({
        where: { id: inv.id, merchantId, fiatWithdrawStatus: null },
        data: { fiatWithdrawStatus: 'FAILED', fiatWithdrawError: 'Bank account (beneficiary) was deleted after requisite creation — auto-payout skipped' },
      });
      if (marked.count > 0) {
        await prisma.auditLog.create({
          data: {
            merchantId,
            action: 'agent.fiat_withdraw_skipped_no_beneficiary',
            entityType: 'Invoice',
            entityId: inv.id,
            details: JSON.parse(JSON.stringify({ targetBeneficiaryId: inv.targetBeneficiaryId })),
          },
        }).catch(() => {});
        createNotification({
          merchantId,
          type: 'CONVERSION_REVIEW',
          title: 'Bank transfer needs attention',
          message: `The bank account selected for requisite ${inv.id.slice(0, 8)}… no longer exists, so it wasn't auto-paid-out. Funds are in your exchange account — pay out manually.`,
          invoiceId: inv.id,
          dedupKey: `bank_withdraw_no_beneficiary:${inv.id}`,
        }).catch(() => {});
      }
      continue;
    }

    // Truncate DOWN to the rail's 0.01 step BEFORE anything else. The
    // settled amount is the chain/exchange-verified net and can carry
    // sub-cent precision (e.g. 26.325648 WBGEL). toFixed(2) rounds
    // half-up → 26.33, which exceeds the actual balance (26.3297…) and
    // WhiteBIT rejects with 422 "Not enough money". Rounding down can
    // never overshoot the balance; the sub-cent residue stays at the
    // exchange as dust.
    const withdrawAmount = new Decimal(inv.fiatAmountSettled!.toString()).toDP(2, Decimal.ROUND_DOWN);

    // Re-check the ACTUAL settled amount against the rail's min/max. The
    // creation-time check was against the merchant-quoted amount; slippage
    // or partial fills can push the real settled amount below the rail
    // minimum (or, in theory, above its max). Dispatching such a withdraw
    // just gets rejected by the enclave/WhiteBIT and churns the invoice.
    // Mark it FAILED atomically instead (fires once — excluded from future
    // polls) and alert the merchant to pay out manually.
    // Checked against the truncated amount — that's what is actually
    // withdrawn, so a value straddling the rail minimum can't slip through.
    const railErr = checkGrossWithinRail(beneficiary.rail, withdrawAmount);
    if (railErr) {
      const marked = await prisma.invoice.updateMany({
        where: { id: inv.id, merchantId, fiatWithdrawStatus: null },
        data: { fiatWithdrawStatus: 'FAILED', fiatWithdrawError: railErr.slice(0, 500) },
      });
      if (marked.count > 0) {
        await prisma.auditLog.create({
          data: {
            merchantId,
            action: 'agent.fiat_withdraw_skipped_rail_bounds',
            entityType: 'Invoice',
            entityId: inv.id,
            details: JSON.parse(JSON.stringify({ rail: beneficiary.rail, settled: withdrawAmount.toFixed(2), error: railErr })),
          },
        }).catch(() => {});
        createNotification({
          merchantId,
          type: 'CONVERSION_REVIEW',
          title: 'Bank transfer needs attention',
          message: `The converted amount for requisite ${inv.id.slice(0, 8)}… is outside the bank rail's limits, so it wasn't auto-paid-out. Funds are in your exchange account — pay out manually.`,
          invoiceId: inv.id,
          dedupKey: `bank_withdraw_rail_bounds:${inv.id}`,
        }).catch(() => {});
      }
      continue;
    }

    // Truncated-down settled amount (see withdrawAmount above) — never
    // exceeds the real exchange balance.
    const amountStr = withdrawAmount.toFixed(2);

    // Atomic claim: only proceeds if still null. If a concurrent agent
    // already claimed, this updates 0 rows and we skip.
    // merchantId in WHERE is defense-in-depth — the candidate query
    // already filtered by merchantId, but scoping the UPDATE keeps the
    // guarantee even if the candidate list is ever sourced differently.
    // claimedAt anchors the sweeper TTL (independent of @updatedAt).
    const claim = await prisma.invoice.updateMany({
      where: { id: inv.id, merchantId, fiatWithdrawStatus: null },
      data: {
        fiatWithdrawStatus: 'QUEUED',
        fiatWithdrawClaimedAt: new Date(),
      },
    });
    if (claim.count === 0) continue;

    fiatWithdrawDispatchTasks.push({
      id: `fiat-withdraw-${inv.id}`,
      type: 'fiat-withdraw' as const,
      action: 'submit' as const,
      invoiceId: inv.id,
      providerId: provider,
      beneficiaryId: inv.targetBeneficiaryId,
      rail: beneficiary.rail,
      amount: amountStr,
      fiatCurrency: inv.fiatCurrency,
      createdAt: new Date().toISOString(),
    });
  }

  // POLL candidates — DISPATCHED invoices with a uniqueId set, last
  // polled > POLL_LEASE_MS ago (or never). Limits how often we hit
  // WhiteBIT /history for the same uniqueId — without this gate, every
  // 10s agent poll re-fetches history for every DISPATCHED row,
  // wasting calls and risking rate-limits.
  const POLL_LEASE_MS = 30_000;
  const pollCutoff = new Date(Date.now() - POLL_LEASE_MS);
  const pollInvoices = await prisma.invoice.findMany({
    where: {
      merchantId,
      fiatWithdrawStatus: 'DISPATCHED',
      fiatWithdrawUniqueId: { not: null },
      OR: [
        { fiatWithdrawLastPolledAt: null },
        { fiatWithdrawLastPolledAt: { lt: pollCutoff } },
      ],
    },
    select: {
      id: true,
      fiatWithdrawUniqueId: true,
      vaspProvider: { select: { name: true } },
    },
    orderBy: { fiatWithdrawLastPolledAt: { sort: 'asc', nulls: 'first' } },
    take: 20,
  });

  // Mark these as polled now. updateMany is fine — even if a concurrent
  // agent's poll request also touches the same rows, the timestamp
  // converges. Cross-tenant safety: scoped to merchantId.
  if (pollInvoices.length > 0) {
    await prisma.invoice.updateMany({
      where: {
        merchantId,
        id: { in: pollInvoices.map((i) => i.id) },
        fiatWithdrawStatus: 'DISPATCHED',
      },
      data: { fiatWithdrawLastPolledAt: new Date() },
    });
  }

  const fiatWithdrawPollTasks = pollInvoices.map((inv) => ({
    id: `fiat-withdraw-${inv.id}`,
    type: 'fiat-withdraw' as const,
    action: 'poll' as const,
    invoiceId: inv.id,
    providerId: inv.vaspProvider?.name?.toLowerCase() ?? 'whitebit',
    uniqueId: inv.fiatWithdrawUniqueId!,
    createdAt: new Date().toISOString(),
  }));

  // Build forward task list — agent handles all VASP interactions.
  // Task ID is `forward-{invoiceId}` and amount is the sum of all ACCEPTED payments.
  // Agent forwards exactly this amount (not full balance) so KYT-flagged funds stay
  // at the deposit address. Using invoiceId ensures multiple payments are forwarded together.
  const forwardTasks = claimedInvoices.flatMap((invoice) => {
    const payments = invoice.payments;
    if (payments.length === 0) return [];

    // Guaranteed non-null by the candidate query filter (status='PAID' AND
    // cryptoAsset/network/depositAddress not null), but narrow for TS.
    if (!invoice.cryptoAsset || !invoice.network || !invoice.depositAddress) {
      console.warn(`[Tasks] Skipping invoice ${invoice.id} with null crypto fields (status=${invoice.id})`);
      return [];
    }

    // Use the first payment's asset (all should match the invoice asset)
    const asset = payments[0].asset || invoice.cryptoAsset;
    const network = invoice.network;
    const isNative = asset === 'ETH' || asset === 'MATIC' || asset === 'TRX';
    const tokenContract = isNative
      ? null
      : TOKEN_CONTRACTS[network]?.[asset] ?? null;

    // Sum all accepted payment amounts using Decimal (no float precision loss)
    let totalAmount = new Decimal(0);
    for (const p of payments) {
      totalAmount = totalAmount.add(new Decimal(p.amount.toString()));
    }

    // Cap forward amount when merchant chose refund_excess (forward only the expected amount)
    if (invoice.overpaymentAction === 'refund_excess' && invoice.cryptoAmount) {
      const cap = new Decimal(invoice.cryptoAmount.toString());
      if (totalAmount.gt(cap)) totalAmount = cap;
    }

    // Skip dust — not worth the gas to forward.
    // Uses the same dust threshold as invoice creation (single source of truth).
    const minAmount = new Decimal(getDustThreshold(asset));
    if (totalAmount.lt(minAmount)) {
      console.log(`[Tasks] Skipping dust forward: ${totalAmount} ${asset} for invoice ${invoice.id} (min ${minAmount})`);
      return [];
    }

    return {
      id: `forward-${invoice.id}`,
      type: 'forward' as const,
      paymentId: payments[0].id, // Primary payment (backward compat)
      paymentIds: payments.map((p) => p.id),
      invoiceId: invoice.id,
      agentForwardTxHash: invoice.agentForwardTxHash,
      depositAddress: invoice.depositAddress,
      derivationIndex: invoice.derivationIndex,
      amount: totalAmount.toString(),
      asset,
      network,
      isNativeToken: isNative,
      tokenContract,
      settlementType: invoice.settlementType,
      fiatCurrency: invoice.fiatCurrency,
      targetAsset: invoice.targetAsset
        || getExchangeTargetAssetForProvider(
          invoice.vaspProvider?.name ?? 'whitebit',
          invoice.fiatCurrency
        ),
      vaspProviderId: invoice.vaspProvider?.name ?? null,
      // Locked exchange rate from invoice creation — agent must use this for limit orders
      exchangeRate: invoice.exchangeRate?.toString() ?? null,
      hop1Rate: (invoice as Record<string, unknown>).hop1Rate?.toString?.() ?? null,
      hop2Rate: (invoice as Record<string, unknown>).hop2Rate?.toString?.() ?? null,
      createdAt: payments[0].detectedAt.toISOString(),
    };
  });

  // Build extra payment forward tasks — per-payment (not per-invoice)
  const extraForwardTasks = claimedExtras.flatMap((payment) => {
    const invoice = payment.invoice;
    // Extra payments only exist on invoices where a primary payment landed,
    // so crypto fields are populated. Narrow defensively for TS.
    if (!invoice.cryptoAsset || !invoice.network || !invoice.depositAddress) {
      console.warn(`[Tasks] Skipping extra forward for payment ${payment.id} (parent invoice has null crypto fields)`);
      return [];
    }
    const asset = payment.asset || invoice.cryptoAsset;
    const network = invoice.network;
    const isNative = asset === 'ETH' || asset === 'MATIC' || asset === 'TRX';
    const tokenContract = isNative
      ? null
      : TOKEN_CONTRACTS[network]?.[asset] ?? null;

    const amount = new Decimal(payment.amount.toString());

    // Uses the same dust threshold as invoice creation (single source of truth).
    const minAmount = new Decimal(getDustThreshold(asset));
    if (amount.lt(minAmount)) {
      console.log(`[Tasks] Skipping dust extra forward: ${amount} ${asset} for payment ${payment.id} (min ${minAmount})`);
      return [];
    }

    return {
      id: `forward-extra-${payment.id}`,
      type: 'forward' as const,
      paymentId: payment.id,
      paymentIds: [payment.id],
      invoiceId: invoice.id,
      depositAddress: invoice.depositAddress,
      derivationIndex: invoice.derivationIndex,
      amount: amount.toString(),
      asset,
      network,
      isNativeToken: isNative,
      tokenContract,
      settlementType: invoice.settlementType,
      fiatCurrency: invoice.fiatCurrency,
      targetAsset: invoice.targetAsset
        || getExchangeTargetAssetForProvider(
          invoice.vaspProvider?.name ?? 'whitebit',
          invoice.fiatCurrency
        ),
      vaspProviderId: invoice.vaspProvider?.name ?? null,
      createdAt: payment.detectedAt.toISOString(),
    };
  });

  // Ensure every refund has a cosign approval (auto-create PENDING if missing).
  // Uses the centralized helper — same logic, same message shape, same expiry.
  if (claimedRefunds.length > 0) {
    const { createRefundCosignApproval } = await import('@/services/refund-cosign');
    for (const refund of claimedRefunds) {
      try {
        await createRefundCosignApproval({
          merchantId,
          refundId: refund.id,
          paymentId: refund.paymentId,
          invoiceId: refund.payment.invoice.id,
          address: refund.toAddress,
          amount: refund.refundAmount.toString(),
        });
      } catch { /* non-fatal — helper handles dedup internally */ }
    }
  }

  // Look up approved cosign approvals for ALL refunds (needed for non-allowlisted addresses)
  const cosignApprovals = claimedRefunds.length > 0
    ? await prisma.cosignApproval.findMany({
        where: {
          merchantId,
          action: 'authorize_refund',
          status: 'APPROVED',
          ackedAt: null, // Not yet consumed
        },
        select: { id: true, params: true, signature: true, configVersion: true },
      })
    : [];

  // Index cosign approvals by refund_id from params
  const cosignByRefundId = new Map<string, { approvalId: string; signature: string; configVersion: number }>();
  for (const a of cosignApprovals) {
    const params = a.params as Record<string, unknown> | null;
    const refundId = params?.refund_id as string | undefined;
    if (refundId && a.signature) {
      cosignByRefundId.set(refundId, {
        approvalId: a.id,
        signature: a.signature,
        configVersion: a.configVersion,
      });
    }
  }

  // Build refund task list
  const refundTasks = claimedRefunds.flatMap((refund) => {
    const inv = refund.payment.invoice;
    // Refunds only exist for invoices with confirmed on-chain payments, so
    // crypto fields are populated. Narrow defensively for TS.
    if (!inv.cryptoAsset || !inv.network || !inv.depositAddress) {
      console.warn(`[Tasks] Skipping refund ${refund.id} (parent invoice has null crypto fields)`);
      return [];
    }
    const asset = refund.payment.asset || inv.cryptoAsset;
    const network = inv.network;
    const isNative = asset === 'ETH' || asset === 'MATIC' || asset === 'TRX';
    const tokenContract = isNative
      ? null
      : TOKEN_CONTRACTS[network]?.[asset] ?? null;

    // Include cosign data for KYT refunds
    const cosign = cosignByRefundId.get(refund.id);

    return {
      id: `refund-${refund.id}`,
      type: 'refund' as const,
      refundId: refund.id,
      paymentId: refund.paymentId,
      invoiceId: refund.payment.invoice.id,
      depositAddress: refund.payment.invoice.depositAddress,
      derivationIndex: refund.payment.invoice.derivationIndex,
      refundAmount: refund.refundAmount.toString(),
      originalAmount: refund.originalAmount.toString(),
      toAddress: refund.toAddress,
      asset,
      network,
      isNativeToken: isNative,
      tokenContract,
      reason: refund.reason,
      createdAt: refund.createdAt.toISOString(),
      // KYT cosign authorization (null for non-KYT refunds)
      riftSignature: cosign?.signature ?? null,
      approvalId: cosign?.approvalId ?? null,
    };
  });

  // ─── Wrong-network recovery tasks ───
  // Deposits the merchant chose to recover (forward/refund) are swept via the
  // enclave refund path — same cosign + TOTP human-in-the-loop as any refund.
  // Emitted as refund-shaped tasks (id `recover-{id}`) carrying the cosign
  // signature once the owner has approved it (2FA). Claim-leased to one executor.
  //
  // CRITICAL: fully isolated in try/catch. This runs on EVERY poll, so an error
  // here (e.g. the table not yet migrated, or a transient DB hiccup) must NEVER
  // break forward/refund/fiat-withdraw task delivery — that would halt the whole
  // money pipeline. On any failure we just return no recovery tasks this poll.
  const recoverTasks = await (async () => {
   try {
    const claimable = await prisma.wrongNetworkDeposit.findMany({
      where: {
        merchantId,
        status: { in: ['FORWARD_REQUESTED', 'REFUND_REQUESTED'] },
        OR: [{ claimExpiresAt: null }, { claimExpiresAt: { lt: now } }],
      },
      select: { id: true },
      take: maxClaimsPerPoll,
    });
    for (const d of claimable) {
      await prisma.wrongNetworkDeposit.updateMany({
        where: {
          id: d.id,
          status: { in: ['FORWARD_REQUESTED', 'REFUND_REQUESTED'] },
          OR: [{ claimExpiresAt: null }, { claimExpiresAt: { lt: now } }],
        },
        data: { claimKeyId: keyId, claimInstanceId: agentAuth.instanceId, claimExpiresAt: leaseExpiresAt },
      });
    }
    const claimed = await prisma.wrongNetworkDeposit.findMany({
      where: {
        merchantId,
        status: { in: ['FORWARD_REQUESTED', 'REFUND_REQUESTED'] },
        claimKeyId: keyId,
        ...(agentAuth.instanceId ? { claimInstanceId: agentAuth.instanceId } : {}),
        claimExpiresAt: { gt: now },
      },
    });
    if (claimed.length === 0) return [];

    // Approved cosign signatures, keyed by the FULL refund_id (the round-specific
    // task id) so a stale previous-round signature can't be matched to a new round.
    const approvals = await prisma.cosignApproval.findMany({
      where: { merchantId, action: 'authorize_refund', status: 'APPROVED', ackedAt: null },
      select: { id: true, params: true, signature: true },
    });
    const sigByTaskId = new Map<string, { approvalId: string; signature: string }>();
    for (const a of approvals) {
      const p = a.params as Record<string, unknown> | null;
      const rid = p?.refund_id as string | undefined;
      if (rid && rid.startsWith('recover-') && a.signature) {
        sigByTaskId.set(rid, { approvalId: a.id, signature: a.signature });
      }
    }

    return claimed.flatMap((d) => {
      if (!d.destination) return [];
      const taskId = recoverTaskId(d.id, d.recoveryRound);
      const cosign = sigByTaskId.get(taskId);
      return [{
        id: taskId,
        type: 'refund' as const,
        refundId: d.id,
        paymentId: d.id,
        invoiceId: d.invoiceId ?? d.id,
        depositAddress: d.depositAddress,
        derivationIndex: d.derivationIndex,
        refundAmount: d.amount.toString(),
        originalAmount: d.amount.toString(),
        toAddress: d.destination,
        asset: d.asset,
        network: d.wrongNetwork,
        isNativeToken: false,
        tokenContract: d.tokenContract,
        reason: `Wrong-network recovery (${d.action})`,
        createdAt: d.createdAt.toISOString(),
        riftSignature: cosign?.signature ?? null,
        approvalId: cosign?.approvalId ?? null,
      }];
    });
   } catch (e) {
     console.error('[Tasks] wrong-network recovery emission failed (non-fatal):', e instanceof Error ? e.message : e);
     return [];
   }
  })();

  return NextResponse.json({
    tasks: [
      ...forwardTasks,
      ...extraForwardTasks,
      ...refundTasks,
      ...recoverTasks,
      ...fiatWithdrawDispatchTasks,
      ...fiatWithdrawPollTasks,
    ],
    forwardCount: forwardTasks.length + extraForwardTasks.length,
    refundCount: refundTasks.length + recoverTasks.length,
    fiatWithdrawCount: fiatWithdrawDispatchTasks.length + fiatWithdrawPollTasks.length,
  });
}
