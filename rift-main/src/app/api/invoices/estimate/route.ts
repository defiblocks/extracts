import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { formatQuoteCryptoAmount } from '@/lib/price-feed';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { getVaspClientForPublicApi } from '@/lib/vasp/factory';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { parseAgentProviders, resolveProvider } from '@/lib/agent-providers';
import { computeGrossForTarget, railMatchesCurrency, railMatchesProvider, checkGrossWithinRail, providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';
import { ENABLED_NETWORKS_TUPLE } from '@/lib/enabled-networks';

const estimateSchema = z.object({
  fiatAmount: z.number().positive().max(1000000),
  fiatCurrency: z.enum(['USD', 'EUR', 'GEL']),
  cryptoAsset: z.enum(['ETH', 'MATIC', 'USDC', 'USDT', 'TRX']),
  // Disabled networks (ETHEREUM off by default; TRON via env) are rejected here.
  network: z.enum(ENABLED_NETWORKS_TUPLE),
  // Optional: when the merchant has selected a beneficiary on the
  // new-invoice form, send the id so we can bake the rail's withdraw
  // fee into the quote (otherwise the customer underpays by ~0.1%).
  // Null/missing = no auto-withdraw planned for this invoice (toggle
  // off, or no IBAN for the chosen currency) — skip the fee gross-up.
  targetBeneficiaryId: z.string().min(1).max(64).optional().nullable(),
});

export async function POST(request: Request) {
  const { error, session } = await requireAuth();
  if (error) return error;

  // Rate limiting
  const rateLimit = await checkRateLimit(
    rateLimiters.apiGeneral,
    session.user.id
  );
  if (!rateLimit.success) {
    return rateLimitExceededResponse(rateLimit);
  }

  try {
    const body = await request.json();
    const data = estimateSchema.parse(body);

    // Use first entry from agentProviders (default provider)
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { agentProviders: true, bankTransferEnabled: true },
    });

    const agentProviders = parseAgentProviders(merchant?.agentProviders);
    let provider: Awaited<ReturnType<typeof resolveProvider>> = null;
    let conversionEnabled = false;

    if (agentProviders.length > 0) {
      const cfg = agentProviders[0];
      provider = await resolveProvider(prisma, cfg.providerId);
      conversionEnabled = !!cfg.conversionEnabled;
    }

    if (!provider) {
      return NextResponse.json(
        { error: 'No active exchange provider configured. Set up providers in the DeFi Tracker.' },
        { status: 400 }
      );
    }

    const targetFiat = new Decimal(data.fiatAmount);

    // Resolve the merchant's per-provider bank-transfer flag and the
    // selected beneficiary's rail. Bank transfer is supported on WhiteBIT +
    // Coinmania; the toggle map is keyed by lower-case provider name.
    const bankTransferMap = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;
    // Provider gate (see invoices/route.ts comment for rationale).
    const bankTransferEnabled = providerSupportsBankTransfer(provider.name)
      && !!bankTransferMap[provider.name.toLowerCase()];

    let withdrawRail: string | null = null;
    if (data.targetBeneficiaryId && bankTransferEnabled && conversionEnabled) {
      // Validate ownership AND rail-currency match. Both are server-side
      // guards — UI shouldn't surface a mismatched id, but a forged or
      // stale request must not bypass the rail/currency invariant.
      const beneficiary = await prisma.merchantBeneficiary.findFirst({
        where: { id: data.targetBeneficiaryId, merchantId: session.user.id },
        select: { rail: true },
      });
      if (!beneficiary) {
        return NextResponse.json(
          { error: 'Selected beneficiary not found.' },
          { status: 400 }
        );
      }
      if (!railMatchesCurrency(beneficiary.rail, data.fiatCurrency)) {
        return NextResponse.json(
          { error: `Beneficiary's rail (${beneficiary.rail}) does not match the invoice's fiat currency (${data.fiatCurrency}).` },
          { status: 400 }
        );
      }
      // Also require the rail to settle through THIS provider (audit A): a GEL
      // beneficiary on WhiteBIT and one on Coinmania both match currency, so
      // without this a mismatched pair would gross the estimate by the wrong
      // provider's fee. Mirrors the guard in invoices/route.ts.
      if (!railMatchesProvider(beneficiary.rail, provider.name)) {
        return NextResponse.json(
          { error: `Selected bank account (${beneficiary.rail}) can't be paid out via ${provider.name}.` },
          { status: 400 }
        );
      }
      withdrawRail = beneficiary.rail;
    }

    // Gross-up the target by the withdraw fee so the merchant's bank
    // receives exactly `targetFiat` after WhiteBIT deducts the fee.
    // No-op when withdrawRail is null (no auto-withdraw planned).
    const grossFiat = withdrawRail
      ? computeGrossForTarget(withdrawRail, targetFiat)
      : targetFiat;

    // Enforce the rail's min/max amount on the gross-up. The enclave
    // refuses to sign withdrawals outside this band; checking here
    // gives the merchant a clear error before they submit instead of
    // a stuck PAID invoice with an auto-withdrawal that will fail.
    if (withdrawRail) {
      const limitErr = checkGrossWithinRail(withdrawRail, grossFiat);
      if (limitErr) {
        return NextResponse.json({ error: limitErr }, { status: 400 });
      }
    }

    // Get quote using public API (no VASP credentials needed for pricing).
    const vaspClient = getVaspClientForPublicApi(provider);

    const quote = await vaspClient.getQuote({
      fromAsset: data.cryptoAsset as 'ETH' | 'MATIC' | 'USDC' | 'USDT' | 'TRX',
      toFiatCurrency: data.fiatCurrency as 'USD' | 'EUR' | 'GEL',
      fiatAmount: grossFiat,
      network: data.network as 'ETHEREUM' | 'POLYGON' | 'TRON',
      // When conversion is OFF the funds stay as crypto at the
      // exchange — no trade happens, so don't charge the customer
      // the trading-fee buffer (would be a phantom 0.1–0.2% markup).
      includeTradingFee: conversionEnabled,
    });

    // Dust threshold — warn if crypto amount is too small to process
    const dustThreshold = getDustThreshold(data.cryptoAsset);
    const belowDust = quote.cryptoAmount.lessThan(dustThreshold);

    return NextResponse.json({
      cryptoAmount: formatQuoteCryptoAmount(quote.cryptoAmount, data.cryptoAsset),
      exchangeRate: quote.exchangeRate.toNumber(),
      ...(belowDust && {
        belowMinimum: true,
        minimumAmount: dustThreshold.toString(),
        error: `Amount too low. Minimum for ${data.cryptoAsset} is ${dustThreshold} ${data.cryptoAsset}.`,
      }),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }
    console.error('Failed to estimate:', error);
    return NextResponse.json(
      { error: 'Failed to get exchange rate estimate' },
      { status: 502 }
    );
  }
}
