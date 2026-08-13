import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { getVaspClientForPublicApi } from '@/lib/vasp/factory';
import { parseAgentProviders, resolveProvider } from '@/lib/agent-providers';
import type { VaspProvider } from '@prisma/client';
import { enabledNetworks, isNetworkEnabled } from '@/lib/enabled-networks';

// RIFT-supported assets and their networks
const RIFT_ASSETS_BASE: { value: string; label: string; networks: string[] }[] = [
  { value: 'ETH', label: 'ETH', networks: ['ETHEREUM'] },
  { value: 'MATIC', label: 'MATIC', networks: ['POLYGON'] },
  { value: 'USDC', label: 'USDC', networks: ['ETHEREUM', 'POLYGON'] }, // TRON excluded: WhiteBIT doesn't support TRC20 USDC
  { value: 'USDT', label: 'USDT', networks: ['ETHEREUM', 'POLYGON', 'TRON'] },
  { value: 'TRX', label: 'TRX', networks: ['TRON'] },
];

const RIFT_NETWORKS_BASE: { value: string; label: string }[] = [
  { value: 'ETHEREUM', label: 'Ethereum' },
  { value: 'POLYGON', label: 'Polygon' },
  { value: 'TRON', label: 'TRON' },
];

// Drop networks that aren't enabled (ETHEREUM off by default, TRON via env), and
// any asset left with no enabled network (e.g. ETH when Ethereum is disabled).
const RIFT_ASSETS = RIFT_ASSETS_BASE
  .map((a) => ({ ...a, networks: enabledNetworks(a.networks) }))
  .filter((a) => a.networks.length > 0);
const RIFT_NETWORKS = RIFT_NETWORKS_BASE.filter((n) => isNetworkEnabled(n.value));

const CURRENCY_LABELS: Record<string, string> = {
  USD: 'USD ($)',
  EUR: 'EUR (€)',
  GEL: 'GEL (₾)',
};

export async function GET() {
  const { error, session } = await requireAuth();
  if (error) return error;

  try {
    // Read agent-cached providers
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { agentProviders: true, settlementCurrency: true },
    });

    const agentProviders = parseAgentProviders(merchant?.agentProviders);

    // Resolve agent providers to VaspProvider records
    const resolved = await Promise.all(
      agentProviders.map((ap) => resolveProvider(prisma, ap.providerId))
    );
    const resolvedProviders = resolved.filter((p): p is VaspProvider => p !== null);

    if (resolvedProviders.length === 0) {
      return NextResponse.json(
        { error: 'No active exchange provider configured. Set up providers in the DeFi Tracker.' },
        { status: 400 }
      );
    }

    // Union support across providers.
    const supportedCurrencies = new Set<string>();
    const assetFiatMap = new Map<string, Set<string>>();

    await Promise.all(
      resolvedProviders.map(async (provider) => {
        // Agent-quoted providers: allow all of our fiat currencies by default.
        if (provider.name === 'coinmania') {
          for (const cur of ['USD', 'EUR', 'GEL']) supportedCurrencies.add(cur);
          for (const a of RIFT_ASSETS) {
            const set = assetFiatMap.get(a.value) ?? new Set<string>();
            set.add('USD'); set.add('EUR'); set.add('GEL');
            assetFiatMap.set(a.value, set);
          }
          return;
        }

        // Server-quoted providers (e.g. WhiteBIT): use provider-declared pairs.
        const client = getVaspClientForPublicApi(provider);
        const vaspPairs = await client.getSupportedConvertPairs();
        for (const pair of vaspPairs) {
          const set = assetFiatMap.get(pair.asset) ?? new Set<string>();
          for (const cur of pair.fiatCurrencies) {
            set.add(cur);
            supportedCurrencies.add(cur);
          }
          assetFiatMap.set(pair.asset, set);
        }
      })
    );

    // Filter RIFT assets to only those supported by the VASP
    const assets = RIFT_ASSETS.filter((asset) => assetFiatMap.has(asset.value));

    // Collect all networks used by the filtered assets
    const usedNetworks = new Set<string>();
    for (const asset of assets) {
      for (const net of asset.networks) {
        usedNetworks.add(net);
      }
    }

    const networks = RIFT_NETWORKS.filter((n) => usedNetworks.has(n.value));

    const currencies = Array.from(supportedCurrencies).map((cur) => ({
      value: cur,
      label: CURRENCY_LABELS[cur] ?? cur,
    }));

    // Deposit limits are provider-specific and are returned alongside quotes in /api/exchange/quotes.
    // Keep this response lightweight (UI only needs dropdown options).
    const minDeposits: Record<string, Record<string, string>> = {};

    // Build providers array for UI dropdown (from agent-cached list)
    const providers = resolvedProviders.map((p) => {
      const agentEntry = agentProviders.find((ap) => ap.providerId === p.name);
      return {
        id: p.id,
        name: p.name,
        displayName: p.displayName,
        conversionEnabled: agentEntry?.conversionEnabled ?? true,
      };
    });

    return NextResponse.json({
      assets,
      currencies,
      networks,
      minDeposits,
      providers,
      settlementCurrency: merchant?.settlementCurrency || 'USD',
    });
  } catch (err) {
    console.error('Failed to fetch available pairs:', err);
    return NextResponse.json(
      { error: 'Failed to fetch available pairs' },
      { status: 500 }
    );
  }
}
