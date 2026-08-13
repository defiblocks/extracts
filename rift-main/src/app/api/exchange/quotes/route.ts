import { NextResponse } from 'next/server';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';
import { getVaspClientForPublicApi } from '@/lib/vasp/factory';
import { formatQuoteCryptoAmount } from '@/lib/price-feed';
import { sanitizeForLog } from '@/lib/log-utils';
import { estimateForwardNetworkFee } from '@/lib/gas-estimate';
import { parseAgentProviders, resolveProvider } from '@/lib/agent-providers';
import { computeGrossForTarget, railMatchesCurrency, railMatchesProvider, providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';
import type { VaspProvider } from '@prisma/client';
import { ENABLED_NETWORKS_TUPLE } from '@/lib/enabled-networks';

export const dynamic = 'force-dynamic';

const schema = z.object({
  fiatAmount: z.number().positive().max(1000000),
  fiatCurrency: z.enum(['USD', 'EUR', 'GEL']),
  cryptoAsset: z.enum(['ETH', 'MATIC', 'USDC', 'USDT', 'TRX']),
  // Disabled networks (ETHEREUM off by default; TRON via env) are rejected here.
  network: z.enum(ENABLED_NETWORKS_TUPLE),
  // Optional — when present, the rates returned bake in the rail's
  // withdraw fee so the merchant sees the same crypto amount they'll
  // get at invoice creation. Without this the displayed crypto would
  // be ~0.1% short of the locked amount when bank-transfer is on.
  targetBeneficiaryId: z.string().min(1).max(64).optional().nullable(),
});

async function isAgentOnline(merchantId: string): Promise<boolean> {
  // Online = ANY active key used within the window. Query the window
  // directly instead of "newest key then check timestamp": Postgres
  // sorts DESC NULLS FIRST, so a never-used key (lastUsedAt = null)
  // would otherwise win the ordering and mask a second, live key.
  const recent = await prisma.agentApiKey.findFirst({
    where: {
      merchantId,
      isActive: true,
      lastUsedAt: { gte: new Date(Date.now() - 120_000) },
    },
    select: { id: true },
  });
  return !!recent;
}

export async function POST(request: Request) {
  const { error, session } = await requirePermission('create_invoice');
  if (error) return error;

  if (!(await isAgentOnline(session.user.id))) {
    return NextResponse.json(
      { error: 'DeFi Tracker is offline. Please start the DeFi Tracker to fetch quotes and create invoices.' },
      { status: 409 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { fiatAmount, fiatCurrency, cryptoAsset, network, targetBeneficiaryId } = parsed.data;
  const fiatAmountDec = new Decimal(fiatAmount);

  // Read agent-cached providers + bank-transfer toggle map (used to
  // gross-up the displayed crypto amount by the rail's withdraw fee
  // when a beneficiary is selected, so the displayed rate matches the
  // locked rate at invoice creation).
  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: { agentProviders: true, bankTransferEnabled: true },
  });

  const agentProviders = parseAgentProviders(merchant?.agentProviders);
  const resolved = await Promise.all(
    agentProviders.map((ap) => resolveProvider(prisma, ap.providerId))
  );
  const resolvedProviders = resolved.filter((p): p is VaspProvider => p !== null);
  const bankTransferMap = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;

  // Resolve the selected beneficiary's rail once (if any) — same
  // ownership + rail-currency guard as the create endpoint. A
  // currency-mismatched id is rejected (vs silently ignored) so the
  // UI surfaces the problem before the merchant submits — otherwise
  // they'd see a quote at the wrong fee level and only fail at
  // create time.
  let selectedRail: string | null = null;
  if (targetBeneficiaryId) {
    const beneficiary = await prisma.merchantBeneficiary.findFirst({
      where: { id: targetBeneficiaryId, merchantId: session.user.id },
      select: { rail: true },
    });
    if (!beneficiary) {
      return NextResponse.json(
        { error: 'Selected bank account not found.' },
        { status: 400 }
      );
    }
    if (!railMatchesCurrency(beneficiary.rail, fiatCurrency)) {
      return NextResponse.json(
        { error: `Selected bank account (${beneficiary.rail}) doesn't accept ${fiatCurrency}.` },
        { status: 400 }
      );
    }
    selectedRail = beneficiary.rail;
  }

  if (resolvedProviders.length === 0) {
    return NextResponse.json(
      { error: 'No exchange provider configured. Set up providers in the DeFi Tracker.' },
      { status: 400 }
    );
  }

  // Compute forward-path network fee once per request (same asset/network across all providers)
  let estimatedNetworkFee: number | null = null;
  let estimatedNetworkFeeAsset: string | null = null;
  try {
    const feeEst = await estimateForwardNetworkFee(
      cryptoAsset as Parameters<typeof estimateForwardNetworkFee>[0],
      network as Parameters<typeof estimateForwardNetworkFee>[1],
    );
    estimatedNetworkFee = feeEst.fee;
    estimatedNetworkFeeAsset = feeEst.feeAsset;
  } catch {
    // Non-fatal: gas estimation may fail temporarily
  }

  const quotes: Array<{
    providerId: string;
    providerName: string;
    providerDisplayName: string;
    source: 'server' | 'agent';
    targetAsset: string | null;
    cryptoAmount: string | null;
    exchangeRate: number | null;
    minDeposit: string | null;
    expiresAt: string | null;
    quoteTtlSeconds: number | null;
    estimatedNetworkFee: number | null;
    estimatedNetworkFeeAsset: string | null;
    networkFeeWarning: string | null;
    error?: string;
  }> = [];

  /** Compute TTL in seconds from an ISO expiry, or null for live/server quotes */
  function quoteTtl(expiresAt: string | null): number | null {
    if (!expiresAt) return null;
    const ms = Date.parse(expiresAt) - Date.now();
    return ms > 0 ? Math.round(ms / 1000) : 0;
  }

  /** Warn if network fee > 50% of the invoice's fiat value.
   *  Compares in fiat terms using the exchange rate to avoid unit mismatches
   *  (network fee is in USD for ERC-20 tokens, native units for native tokens). */
  function feeWarning(exchangeRate: number | null): string | null {
    if (estimatedNetworkFee === null || !exchangeRate || exchangeRate <= 0) return null;
    // exchangeRate = fiat units per 1 crypto.
    // For native tokens: fee is in native, so feeInFiat = fee * exchangeRate.
    // For ERC-20 (fee in USD): exchangeRate ≈ fiat/stablecoin ≈ fiat/USD, so
    //   feeInFiat ≈ feeUSD * exchangeRate. Approximate but accurate within ~1%.
    const feeInFiat = estimatedNetworkFee * exchangeRate;
    if (feeInFiat > fiatAmount * 0.5) {
      return `Network fee (~${estimatedNetworkFee.toFixed(4)} ${estimatedNetworkFeeAsset}) may exceed 50% of the payment amount. Consider a larger invoice.`;
    }
    return null;
  }

  const feeFields = {
    estimatedNetworkFee,
    estimatedNetworkFeeAsset,
  };

  for (const provider of resolvedProviders) {
    // Per-provider fee policy: only gross-up when conversion AND
    // bank-transfer are both enabled for THIS provider AND a rail is
    // selected. Mirrors the locked-rate logic in invoices/route.ts.
    const providerEntry = agentProviders.find((p) => p.providerId === provider.name);
    const providerConversionEnabled = !!providerEntry?.conversionEnabled;
    const providerBankTransferEnabled = providerSupportsBankTransfer(provider.name)
      && !!bankTransferMap[provider.name.toLowerCase()];
    // Only gross up with the pinned rail if it actually settles through THIS
    // provider (audit A): one selectedRail is reused across every provider in
    // this multi-provider quote loop, so without the provider check a pinned
    // Coinmania beneficiary would add its 1 GEL fee to the WhiteBIT quote too.
    const providerRail = (providerConversionEnabled && providerBankTransferEnabled
      && selectedRail && railMatchesProvider(selectedRail, provider.name)) ? selectedRail : null;
    const providerGrossFiat = providerRail
      ? computeGrossForTarget(providerRail, fiatAmountDec)
      : fiatAmountDec;

    if (provider.name === 'coinmania') {
      const q = await prisma.merchantExchangeQuote.findUnique({
        where: {
          merchantId_providerName_cryptoAsset_network_fiatCurrency: {
            merchantId: session.user.id,
            providerName: 'coinmania',
            cryptoAsset,
            network,
            fiatCurrency,
          },
        },
      });

      if (!q) {
        quotes.push({
          providerId: provider.id,
          providerName: provider.name,
          providerDisplayName: provider.displayName,
          source: 'agent',
          targetAsset: null,
          cryptoAmount: null,
          exchangeRate: null,
          minDeposit: null,
          expiresAt: null,
          quoteTtlSeconds: null,
          networkFeeWarning: null,
          ...feeFields,
          error: 'No quote available (agent has not published rates yet)',
        });
        continue;
      }

      if (q.ask.toNumber() <= 0) {
        quotes.push({
          providerId: provider.id,
          providerName: provider.name,
          providerDisplayName: provider.displayName,
          source: 'agent',
          targetAsset: q.targetAsset,
          cryptoAmount: null,
          exchangeRate: null,
          minDeposit: null,
          expiresAt: q.expiresAt.toISOString(),
          quoteTtlSeconds: quoteTtl(q.expiresAt.toISOString()),
          networkFeeWarning: null,
          ...feeFields,
          error: 'Invalid quote price',
        });
        continue;
      }

      // Always return the last known quote data even if technically expired.
      // The agent publishes fresh rates every ~10s; showing stale data briefly
      // is better than flashing "Quote expired" errors in the UI.
      // Coinmania shop rates include bid/ask spread.
      // We "sell" crypto to receive the targetAsset, so required crypto must be computed using ASK.
      // ask = fiat units per 1 crypto. Required crypto = providerGrossFiat / ask.
      // providerGrossFiat includes the bank-withdraw fee gross-up when this
      // provider auto-pays out to a bank (Coinmania: flat 1 GEL), else equals
      // fiatAmountDec. Coinmania HAS a fiat-withdraw API — don't assume un-grossed.
      const cryptoRequired = providerGrossFiat.div(new Decimal(q.ask.toString()));
      const cryptoAmountStr = formatQuoteCryptoAmount(cryptoRequired, cryptoAsset);
      quotes.push({
        providerId: provider.id,
        providerName: provider.name,
        providerDisplayName: provider.displayName,
        source: 'agent',
        targetAsset: q.targetAsset,
        cryptoAmount: cryptoAmountStr,
        exchangeRate: q.ask.toNumber(),
        minDeposit: null,
        expiresAt: q.expiresAt.toISOString(),
        quoteTtlSeconds: quoteTtl(q.expiresAt.toISOString()),
        networkFeeWarning: feeWarning(q.ask.toNumber()),
        ...feeFields,
      });
      continue;
    }

    // Default: server-side public pricing (e.g., WhiteBIT).
    try {
      const vaspClient = getVaspClientForPublicApi(provider);

      const quote = await vaspClient.getQuote({
        fromAsset: cryptoAsset,
        toFiatCurrency: fiatCurrency,
        // grossFiat = target + withdraw fee gross-up (no-op when no
        // rail is locked for this provider).
        fiatAmount: providerGrossFiat,
        network,
        // Skip trading fee buffer when conversion is off — funds
        // stay as crypto, no trade.
        includeTradingFee: providerConversionEnabled,
      });

      let minDeposit: string | null = null;
      try {
        const limits = await vaspClient.getDepositLimits(cryptoAsset, network);
        minDeposit = limits.minDeposit.toString();
      } catch {
        // Non-fatal: some providers may not expose deposit limits.
      }

      const cryptoAmountStr = formatQuoteCryptoAmount(quote.cryptoAmount, cryptoAsset);
      quotes.push({
        providerId: provider.id,
        providerName: provider.name,
        providerDisplayName: provider.displayName,
        source: 'server',
        targetAsset: null,
        cryptoAmount: cryptoAmountStr,
        exchangeRate: quote.exchangeRate.toNumber(),
        minDeposit,
        expiresAt: null,
        quoteTtlSeconds: null, // Server quotes are live
        networkFeeWarning: feeWarning(quote.exchangeRate.toNumber()),
        ...feeFields,
      });
    } catch (err) {
      quotes.push({
        providerId: provider.id,
        providerName: provider.name,
        providerDisplayName: provider.displayName,
        source: 'server',
        targetAsset: null,
        cryptoAmount: null,
        exchangeRate: null,
        minDeposit: null,
        expiresAt: null,
        quoteTtlSeconds: null,
        networkFeeWarning: null,
        ...feeFields,
        error: err instanceof Error ? String(sanitizeForLog(err.message)) : 'Quote failed',
      });
    }
  }

  return NextResponse.json(
    { quotes },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
