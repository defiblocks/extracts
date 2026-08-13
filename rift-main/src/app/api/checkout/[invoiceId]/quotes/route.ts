import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import Decimal from 'decimal.js';
import { prisma } from '@/lib/prisma';
import { getVaspClientForPublicApi } from '@/lib/vasp/factory';
import { formatQuoteCryptoAmount, getAssetDisplayDecimals } from '@/lib/price-feed';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { parseAgentProviders, findProvider } from '@/lib/agent-providers';
import { computeGrossForTarget, railMatchesCurrency, providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse, resolveClientIp } from '@/lib/rate-limit';
import { sanitizeForLog } from '@/lib/log-utils';
import { filterAssetNetworks } from '@/lib/enabled-networks';
import type { Asset, Network } from '@prisma/client';

export const dynamic = 'force-dynamic';

// Same source-of-truth as src/app/api/invoices/route.ts. Disabled networks
// (ETHEREUM off by default — untested; TRON via env) are filtered out, so the
// customer asset picker never offers a quote on a disabled network.
const VALID_ASSET_NETWORK = filterAssetNetworks({
  ETH: ['ETHEREUM'],
  MATIC: ['POLYGON'],
  USDC: ['ETHEREUM', 'POLYGON'], // TRON excluded — WhiteBIT doesn't support TRC20 USDC deposits
  USDT: ['ETHEREUM', 'POLYGON', 'TRON'],
  TRX: ['TRON'],
}) as Record<Asset, Network[]>;

/**
 * GET /api/checkout/[invoiceId]/quotes
 *
 * Public endpoint — customer-facing picker. Returns the live crypto amount
 * for every (asset, network) pair the merchant's providers support, computed
 * against the invoice's locked fiat amount with the merchant's fee toggles
 * honored (same gross-up math as invoice creation).
 *
 * Only valid for invoices with `assetPickerMode === 'customer_choice'` that
 * haven't been picked yet (status === 'CREATED'). After pick, the
 * /api/checkout/[id] endpoint returns the locked pair directly.
 *
 * Rate-limited to 30/min per invoiceId. Customer doesn't see fees — the
 * cryptoAmount already bakes in conversion + bank-transfer gross-up.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { invoiceId } = await params;
    const headersList = await headers();

    // Two-tier rate limit on this public endpoint:
    //   1. Per-IP across all invoices — blocks an attacker rotating invoice IDs.
    //   2. Per-invoice — allows legitimate 5s polling without an IP from
    //      blowing the per-invoice cap if multiple customers somehow share an IP.
    // Untrusted callers collapse into one 'untrusted' bucket via resolveClientIp.
    const ip = resolveClientIp(headersList);
    const rlIp = await checkRateLimit(rateLimiters.checkoutQuotesIp, ip);
    if (!rlIp.success) {
      return rateLimitExceededResponse(rlIp);
    }
    const rl = await checkRateLimit(rateLimiters.checkoutQuotes, invoiceId);
    if (!rl.success) {
      return rateLimitExceededResponse(rl);
    }

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        merchantId: true,
        assetPickerMode: true,
        status: true,
        fiatAmount: true,
        fiatCurrency: true,
        targetBeneficiaryId: true,
        expiresAt: true,
        // The merchant locks the VASP at invoice creation. The customer
        // can only pick (asset, network) pairs this provider supports —
        // we never let the client choose the VASP.
        vaspProviderId: true,
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Cross-tenant isolation: on custom domains, only serve the merchant's own invoices.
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
        { error: 'This invoice is no longer accepting asset selection.' },
        { status: 409 }
      );
    }

    if (invoice.expiresAt < new Date()) {
      return NextResponse.json({ error: 'Invoice expired' }, { status: 410 });
    }

    // The customer is bound to the merchant's chosen VASP. Resolve it.
    if (!invoice.vaspProviderId) {
      return NextResponse.json(
        { error: 'Merchant has no exchange provider configured for this invoice.' },
        { status: 502 }
      );
    }
    const merchant = await prisma.merchant.findUnique({
      where: { id: invoice.merchantId },
      select: { agentProviders: true, bankTransferEnabled: true },
    });
    const agentProviders = parseAgentProviders(merchant?.agentProviders);
    // Look up by DB id (cuid stored on the invoice), NOT by name.
    // resolveProvider() matches on .name and would return null.
    const provider = await prisma.vaspProvider.findFirst({
      where: { id: invoice.vaspProviderId, isEnabled: true },
    });
    // Confirm the merchant still has this provider in their active agent
    // setup — they may have disconnected it after invoice creation.
    if (!provider || !findProvider(agentProviders, provider.name)) {
      return NextResponse.json(
        { error: "Merchant's exchange provider is no longer available." },
        { status: 502 }
      );
    }
    const bankTransferMap = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;

    // Resolve target beneficiary once — used for gross-up across all pairs.
    let selectedRail: string | null = null;
    if (invoice.targetBeneficiaryId) {
      const beneficiary = await prisma.merchantBeneficiary.findFirst({
        where: { id: invoice.targetBeneficiaryId, merchantId: invoice.merchantId },
        select: { rail: true },
      });
      // Silently ignore deleted beneficiaries here — funds will stay at the
      // exchange post-pick (matches dispatch query's NULL skip). We don't
      // surface this to the customer; the merchant deals with it.
      if (beneficiary && railMatchesCurrency(beneficiary.rail, invoice.fiatCurrency)) {
        selectedRail = beneficiary.rail;
      }
    }

    const fiatAmountDec = new Decimal(invoice.fiatAmount.toString());

    type PairQuote = {
      asset: Asset;
      network: Network;
      cryptoAmount: string;
      providerName: string;
    };
    const pairs: PairQuote[] = [];

    // Single provider — locked by the merchant at invoice creation. The
    // customer can only pick pairs this provider supports; we never let
    // the client choose the VASP.
    const providerEntry = findProvider(agentProviders, provider.name);
    const providerConversionEnabled = !!providerEntry?.conversionEnabled;
    const providerBankTransferEnabled = providerSupportsBankTransfer(provider.name)
      && !!bankTransferMap[provider.name.toLowerCase()];
    const providerRail = (providerConversionEnabled && providerBankTransferEnabled) ? selectedRail : null;
    const providerGrossFiat = providerRail
      ? computeGrossForTarget(providerRail, fiatAmountDec)
      : fiatAmountDec;

    for (const [assetStr, networks] of Object.entries(VALID_ASSET_NETWORK)) {
      const asset = assetStr as Asset;
      for (const network of networks) {
        try {
          let cryptoAmount: Decimal;

          if (provider.name === 'coinmania') {
            // Agent-published rates. Skip silently if unavailable for this pair.
            const q = await prisma.merchantExchangeQuote.findUnique({
              where: {
                merchantId_providerName_cryptoAsset_network_fiatCurrency: {
                  merchantId: invoice.merchantId,
                  providerName: 'coinmania',
                  cryptoAsset: asset,
                  network,
                  fiatCurrency: invoice.fiatCurrency,
                },
              },
            });
            if (!q || q.ask.toNumber() <= 0) continue;
            cryptoAmount = providerGrossFiat.div(new Decimal(q.ask.toString()));
          } else {
            // Server-side public pricing (WhiteBIT).
            const vaspClient = getVaspClientForPublicApi(provider);
            const quote = await vaspClient.getQuote({
              fromAsset: asset,
              toFiatCurrency: invoice.fiatCurrency,
              fiatAmount: providerGrossFiat,
              network,
              includeTradingFee: providerConversionEnabled,
            });

            // Skip pairs below minimum deposit (same gate as invoice creation).
            try {
              const limits = await vaspClient.getDepositLimits(asset, network);
              if (quote.cryptoAmount.lessThan(limits.minDeposit)) continue;
            } catch {
              // If limits unavailable, fall through — pick endpoint will re-check.
            }

            cryptoAmount = quote.cryptoAmount;
          }

          // Round to wallet-friendly decimals + dust gate.
          cryptoAmount = cryptoAmount.toDecimalPlaces(getAssetDisplayDecimals(asset), Decimal.ROUND_CEIL);
          if (cryptoAmount.lessThan(getDustThreshold(asset))) continue;

          pairs.push({
            asset,
            network,
            cryptoAmount: formatQuoteCryptoAmount(cryptoAmount, asset),
            providerName: provider.name,
          });
        } catch (err) {
          // Provider may not support this pair, or transient API failure.
          // Non-fatal — pair is skipped from the picker.
          console.warn('[CheckoutQuotes] Pair skipped:', provider.name, asset, network, sanitizeForLog(err));
          continue;
        }
      }
    }

    return NextResponse.json(
      {
        fiatAmount: invoice.fiatAmount.toNumber(),
        fiatCurrency: invoice.fiatCurrency,
        expiresAt: invoice.expiresAt.toISOString(),
        pairs,
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    console.error('[CheckoutQuotes] Failed:', sanitizeForLog(err));
    return NextResponse.json({ error: 'Failed to load quotes' }, { status: 500 });
  }
}
