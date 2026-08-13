import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { prisma } from '@/lib/prisma';
import { getAssetDisplayDecimals, formatQuoteCryptoAmount } from '@/lib/price-feed';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { getVaspClientForPublicApi } from '@/lib/vasp/factory';
import { getExchangeTargetAssetForProvider } from '@/lib/vasp/types';
import { parseAgentProviders, findProvider } from '@/lib/agent-providers';
import { computeGrossForTarget, railMatchesCurrency, checkGrossWithinRail, providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse, resolveClientIp } from '@/lib/rate-limit';
import { claimDepositAddress } from '@/lib/address-claim';
import { unsubscribeAddress } from '@/lib/alchemy';
import { sanitizeForLog } from '@/lib/log-utils';
import { estimateForwardNetworkFee } from '@/lib/gas-estimate';
import { filterAssetNetworks } from '@/lib/enabled-networks';
import type { Asset, Network } from '@prisma/client';

export const dynamic = 'force-dynamic';

// Disabled networks (ETHEREUM off by default — untested; TRON via env) are
// filtered out, so a customer cannot pick them even via a crafted request.
const VALID_ASSET_NETWORK: Record<string, string[]> = filterAssetNetworks({
  ETH: ['ETHEREUM'],
  MATIC: ['POLYGON'],
  USDC: ['ETHEREUM', 'POLYGON'],
  USDT: ['ETHEREUM', 'POLYGON', 'TRON'],
  TRX: ['TRON'],
});

const pickSchema = z.object({
  cryptoAsset: z.enum(['ETH', 'MATIC', 'USDC', 'USDT', 'TRX']),
  network: z.enum(['ETHEREUM', 'POLYGON', 'TRON']),
});

/**
 * POST /api/invoices/[invoiceId]/choose-asset
 *
 * Public, customer-facing. Atomically locks the (asset, network) pair on an
 * `assetPickerMode='customer_choice'` invoice: re-runs the same pricing +
 * dust + min-deposit + rail-gross-up math as merchant creation, claims a
 * deposit address, locks rates, records disclosure consent, transitions
 * `CREATED → AWAITING_PAYMENT`. Idempotent under concurrency via guarded
 * updateMany.
 *
 * Returns the populated invoice for the checkout page to re-render with the
 * normal payment view (QR + address).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { invoiceId } = await params;
    const headersList = await headers();

    // Two-tier rate limit on this final-mutation public endpoint:
    //   1. Per-IP across all invoices — blocks an attacker rotating invoice IDs
    //      to amplify pool-claim load.
    //   2. Per-invoice — small bucket since pick is a one-shot lock; legitimate
    //      retries are rare (only transient 5xx errors retry).
    const ip = resolveClientIp(headersList);
    const rlIp = await checkRateLimit(rateLimiters.checkoutPickIp, ip);
    if (!rlIp.success) {
      return rateLimitExceededResponse(rlIp);
    }
    const rl = await checkRateLimit(rateLimiters.checkoutPick, invoiceId);
    if (!rl.success) {
      return rateLimitExceededResponse(rl);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = pickSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid data', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const { cryptoAsset, network } = parsed.data;

    if (!VALID_ASSET_NETWORK[cryptoAsset]?.includes(network)) {
      return NextResponse.json(
        { error: 'Invalid asset/network combination.' },
        { status: 400 }
      );
    }

    // Load invoice + merchant + wallets in one round-trip.
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        merchant: {
          include: {
            wallets: { where: { type: 'invoice' } },
          },
        },
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Cross-tenant isolation on custom domains.
    const domainMerchantId = headersList.get('x-merchant-id');
    if (domainMerchantId && invoice.merchantId !== domainMerchantId) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    if (invoice.assetPickerMode !== 'customer_choice') {
      return NextResponse.json(
        { error: 'This invoice has a fixed asset — no customer pick required.' },
        { status: 400 }
      );
    }

    if (invoice.status !== 'CREATED') {
      return NextResponse.json(
        { error: 'This invoice has already been picked or is no longer open.' },
        { status: 409 }
      );
    }

    if (invoice.expiresAt < new Date()) {
      return NextResponse.json({ error: 'Invoice expired' }, { status: 410 });
    }

    const merchant = invoice.merchant;

    // Lock to the merchant's chosen VASP — the customer cannot pick the
    // provider. If that provider can't quote the picked (asset, network),
    // we reject so the customer picks a different pair (matches what was
    // visible on the picker).
    if (!invoice.vaspProviderId) {
      return NextResponse.json(
        { error: 'Merchant has no exchange provider configured for this invoice.' },
        { status: 502 }
      );
    }
    const agentProviders = parseAgentProviders(merchant.agentProviders);
    // Look up by DB id (cuid stored on the invoice), NOT by name.
    // resolveProvider() matches on .name and would return null.
    const provider = await prisma.vaspProvider.findFirst({
      where: { id: invoice.vaspProviderId, isEnabled: true },
    });
    if (!provider || !findProvider(agentProviders, provider.name)) {
      return NextResponse.json(
        { error: "Merchant's exchange provider is no longer available." },
        { status: 502 }
      );
    }

    // TRON prerequisite gates — deferred from creation since the network was
    // not known then.
    if (network === 'TRON') {
      const tronErrors: string[] = [];
      if (!process.env.TRON_RPC_URL) tronErrors.push('TRON RPC URL not configured on server');
      const tronConfig = await prisma.networkConfig.findUnique({ where: { network: 'TRON' } });
      if (!tronConfig || !tronConfig.isEnabled) tronErrors.push('TRON network is not enabled');
      if (tronErrors.length > 0) {
        return NextResponse.json(
          { error: `TRON is not fully configured: ${tronErrors.join('; ')}` },
          { status: 503 }
        );
      }
    }

    // Lookup HD wallet for the picked network. Same fallback as merchant flow
    // (POLYGON → ETHEREUM wallet).
    let hdWallet = merchant.wallets.find(
      (w) => w.type === 'invoice' && w.xpub && w.network === network
    );
    if (!hdWallet && network === 'POLYGON') {
      hdWallet = merchant.wallets.find(
        (w) => w.type === 'invoice' && w.xpub && w.network === 'ETHEREUM'
      );
    }
    if (!hdWallet?.xpub) {
      return NextResponse.json(
        { error: `Merchant has no ${network} wallet configured.` },
        { status: 502 }
      );
    }

    const bankTransferMap = (merchant.bankTransferEnabled ?? {}) as Record<string, boolean>;
    const fiatAmount = new Decimal(invoice.fiatAmount.toString());

    // Resolve fee flags for the merchant's locked provider — same logic as
    // /api/invoices creation and /api/checkout/[id]/quotes.
    const agentEntryForFlags = findProvider(agentProviders, provider.name);
    const conversionEnabled = !!agentEntryForFlags?.conversionEnabled;
    const bankTransferEnabled = providerSupportsBankTransfer(provider.name)
      && !!bankTransferMap[provider.name.toLowerCase()];

    let lockedRail: string | null = null;
    if (invoice.targetBeneficiaryId && conversionEnabled && bankTransferEnabled) {
      const beneficiary = await prisma.merchantBeneficiary.findFirst({
        where: { id: invoice.targetBeneficiaryId, merchantId: invoice.merchantId },
        select: { rail: true },
      });
      if (beneficiary && railMatchesCurrency(beneficiary.rail, invoice.fiatCurrency)) {
        lockedRail = beneficiary.rail;
      }
    }
    const grossFiat = lockedRail ? computeGrossForTarget(lockedRail, fiatAmount) : fiatAmount;
    if (lockedRail) {
      const limitErr = checkGrossWithinRail(lockedRail, grossFiat);
      if (limitErr) {
        return NextResponse.json({ error: limitErr }, { status: 400 });
      }
    }

    let cryptoAmount: Decimal;
    let exchangeRate: Decimal;
    let lockedHop1Rate: Decimal | null = null;
    let lockedHop2Rate: Decimal | null = null;

    try {
      if (provider.name === 'coinmania') {
        const q = await prisma.merchantExchangeQuote.findUnique({
          where: {
            merchantId_providerName_cryptoAsset_network_fiatCurrency: {
              merchantId: invoice.merchantId,
              providerName: 'coinmania',
              cryptoAsset,
              network,
              fiatCurrency: invoice.fiatCurrency,
            },
          },
        });
        if (!q || q.ask.toNumber() <= 0) {
          return NextResponse.json(
            { error: "This asset isn't available right now. Pick another." },
            { status: 502 }
          );
        }
        exchangeRate = new Decimal(q.ask.toString());
        cryptoAmount = grossFiat.div(exchangeRate);
        // Lock the quoted rate so the forward task carries it — the agent
        // refuses to convert below it (locked first, then a slippage floor),
        // same protection WhiteBIT limit orders get. Coinmania is single-hop.
        lockedHop1Rate = exchangeRate;
      } else {
        const vaspClient = getVaspClientForPublicApi(provider);
        const quote = await vaspClient.getQuote({
          fromAsset: cryptoAsset,
          toFiatCurrency: invoice.fiatCurrency,
          fiatAmount: grossFiat,
          network,
          includeTradingFee: conversionEnabled,
        });

        try {
          const limits = await vaspClient.getDepositLimits(cryptoAsset, network);
          if (quote.cryptoAmount.lessThan(limits.minDeposit)) {
            return NextResponse.json(
              {
                error: `Invoice amount too low. Minimum for ${cryptoAsset} on ${network} is ${limits.minDeposit} ${cryptoAsset}. Pick a different asset.`,
              },
              { status: 400 }
            );
          }
        } catch {
          // Limits unavailable — proceed with the quote.
        }

        cryptoAmount = quote.cryptoAmount;
        exchangeRate = quote.exchangeRate;
        lockedHop1Rate = quote.hop1Rate ?? null;
        lockedHop2Rate = quote.hop2Rate ?? null;
      }
    } catch (quoteError) {
      console.error('[ChooseAsset] Quote failed:', sanitizeForLog(quoteError));
      return NextResponse.json(
        { error: "This asset isn't available right now. Pick another." },
        { status: 502 }
      );
    }

    cryptoAmount = cryptoAmount.toDecimalPlaces(getAssetDisplayDecimals(cryptoAsset), Decimal.ROUND_CEIL);
    if (cryptoAmount.lessThan(getDustThreshold(cryptoAsset))) {
      return NextResponse.json(
        { error: `Amount too small to process — pick a different asset.` },
        { status: 400 }
      );
    }

    // Claim address from pool. Helper handles retry + subscribe + release-on-failure.
    const claim = await claimDepositAddress(hdWallet.id, network);
    if (!claim.ok) {
      return NextResponse.json({ error: claim.error }, { status: claim.status });
    }

    // Compute network fee for the disclosure record + warning.
    let networkFeeEstimate = 0;
    let networkFeeAsset: string | null = null;
    try {
      const feeEst = await estimateForwardNetworkFee(
        cryptoAsset as Parameters<typeof estimateForwardNetworkFee>[0],
        network as Parameters<typeof estimateForwardNetworkFee>[1],
      );
      networkFeeEstimate = feeEst.fee;
      networkFeeAsset = feeEst.feeAsset;
    } catch {
      // Non-fatal
    }

    const ipAddress = headersList.get('x-forwarded-for')?.split(',')[0]
      || headersList.get('x-real-ip')
      || 'unknown';
    const userAgent = headersList.get('user-agent') || 'unknown';
    const now = new Date();

    // Atomic lock-in. Guarded by status='CREATED' so a second concurrent pick
    // sees 0 rows updated and we return 409.
    try {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.invoice.updateMany({
          where: { id: invoice.id, status: 'CREATED', assetPickerMode: 'customer_choice' },
          data: {
            walletId: hdWallet!.id,
            derivationIndex: claim.derivationIndex,
            cryptoAsset: cryptoAsset as Asset,
            network: network as Network,
            depositAddress: claim.address,
            cryptoAmount,
            exchangeRate,
            exchangeRateLockedAt: now,
            hop1Rate: lockedHop1Rate,
            hop2Rate: lockedHop2Rate,
            // vaspProviderId is intentionally NOT updated — the merchant
            // locks it at creation and the customer can only pick within
            // what that provider supports.
            targetAsset: getExchangeTargetAssetForProvider(provider!.name, invoice.fiatCurrency),
            assetChosenAt: now,
            status: 'AWAITING_PAYMENT',
          },
        });

        if (updated.count === 0) {
          // Concurrent pick won the race.
          throw new Error('CONFLICT');
        }

        // Link deposit address record to the invoice.
        await tx.depositAddress.update({
          where: { id: claim.claimedId },
          data: { invoiceId: invoice.id },
        });

        // Record disclosure consent atomically — picking implies acceptance.
        await tx.disclosureConsent.create({
          data: {
            invoiceId: invoice.id,
            disclosureVersion: '2.0',
            networkFeeEstimate,
            networkFeeAsset,
            ipAddress,
            userAgent,
          },
        });

        // Audit log.
        await tx.auditLog.create({
          data: {
            merchantId: invoice.merchantId,
            action: 'checkout.asset_chosen',
            entityType: 'Invoice',
            entityId: invoice.id,
            details: {
              cryptoAsset,
              network,
              cryptoAmount: cryptoAmount.toString(),
              exchangeRate: exchangeRate.toString(),
              providerName: provider!.name,
              ipAddress,
            },
          },
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT') {
        // Concurrent pick won the race. Roll back our side effects:
        //   1. Release the address back to the pool.
        //   2. Unsubscribe from Alchemy — the helper subscribed it before we
        //      knew we'd lose; otherwise an unrouted webhook would fire if
        //      a payment arrives at this orphan address.
        await prisma.depositAddress.update({
          where: { id: claim.claimedId },
          data: { status: 'available', usedAt: null, invoiceId: null },
        }).catch(() => {});
        unsubscribeAddress(claim.address, network as Network).catch(() => {});
        return NextResponse.json(
          { error: 'This invoice was already picked by someone else.' },
          { status: 409 }
        );
      }
      throw err;
    }

    return NextResponse.json({
      success: true,
      cryptoAsset,
      network,
      cryptoAmount: formatQuoteCryptoAmount(cryptoAmount, cryptoAsset),
      depositAddress: claim.address,
      exchangeRate: exchangeRate.toNumber(),
    });
  } catch (err) {
    console.error('[ChooseAsset] Failed:', sanitizeForLog(err));
    return NextResponse.json({ error: 'Failed to lock asset choice' }, { status: 500 });
  }
}
