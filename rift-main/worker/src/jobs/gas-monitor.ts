import { prisma } from '../lib/prisma.js';
import { createNotification } from '../lib/notification.js';

// Gas wallet balance monitor.
//
// The DeFi Tracker funds every forward/refund's network fee from the
// merchant's gas wallet (Pillar 9). When it runs dry, tasks don't fail —
// they silently retry forever as "waiting", and the only signal was the
// gas-health card inside the Tracker UI. This job alerts the merchant
// proactively so tasks never stall unnoticed.
//
// Scope: POLYGON + TRON only — the networks where forwards actually run.
// Ethereum mainnet is deliberately excluded: most merchants never fund
// ETH mainnet gas (it would alert perpetually) and wrong-network
// recoveries fund gas ad-hoc.
//
// Thresholds mirror the Tracker UI's gas-health card (GasWallet.tsx).
// Notification dedup: one alert per merchant+network per UTC day.

const THRESHOLDS: Record<string, number> = {
  POLYGON: 0.1, // POL
  TRON: 15, // TRX
};

const AGENT_ACTIVE_WINDOW_MS = 10 * 60 * 1000; // only alert merchants with a live Tracker

async function getEvmBalance(rpcUrl: string, address: string): Promise<number | null> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: string };
    if (!data.result) return null;
    return Number(BigInt(data.result)) / 1e18;
  } catch {
    return null;
  }
}

async function getTrxBalance(address: string): Promise<number | null> {
  const base = process.env.TRON_RPC_URL;
  if (!base) return null;
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/wallet/getaccount`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {}),
      },
      body: JSON.stringify({ address, visible: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { balance?: number };
    // Unactivated account returns {} — treat as zero balance.
    return (data.balance ?? 0) / 1e6;
  } catch {
    return null;
  }
}

export async function scanGasWallets(): Promise<void> {
  const activeSince = new Date(Date.now() - AGENT_ACTIVE_WINDOW_MS);

  // Merchants with a live Tracker (a dead Tracker has bigger problems and
  // its own offline signal — don't stack low-gas noise on top).
  const activeKeys = await prisma.agentApiKey.findMany({
    where: { isActive: true, lastUsedAt: { gte: activeSince } },
    select: { merchantId: true },
  });
  const activeMerchants = [...new Set(activeKeys.map((k: { merchantId: string }) => k.merchantId))];
  if (activeMerchants.length === 0) return;

  const wallets = await prisma.wallet.findMany({
    where: {
      merchantId: { in: activeMerchants },
      type: 'invoice',
      network: { in: ['POLYGON', 'TRON'] },
      gasAddress: { not: null },
    },
    select: { merchantId: true, network: true, gasAddress: true },
  });

  const polygonRpc = process.env.POLYGON_RPC_URL
    || (process.env.ALCHEMY_API_KEY ? `https://polygon-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : null);

  // Only alert for networks the merchant actually uses: the Tracker
  // registers a TRON wallet for every merchant, so without this gate a
  // Polygon-only merchant would get daily "TRX gas low" alerts forever.
  const activitySince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const recentNetworks = await prisma.invoice.groupBy({
    by: ['merchantId', 'network'],
    where: {
      merchantId: { in: activeMerchants },
      network: { in: ['POLYGON', 'TRON'] },
      createdAt: { gte: activitySince },
    },
  });
  // network is typed nullable on Invoice (customer_choice pre-pick), but the
  // where-filter above guarantees non-null here.
  const activeNetworkKeys = new Set(recentNetworks.map((r: { merchantId: string; network: string | null }) => `${r.merchantId}:${r.network}`));

  const utcDay = new Date().toISOString().slice(0, 10);
  let lowCount = 0;

  for (const w of wallets) {
    if (!activeNetworkKeys.has(`${w.merchantId}:${w.network}`)) continue;
    const threshold = THRESHOLDS[w.network];
    let balance: number | null = null;
    if (w.network === 'POLYGON') {
      if (!polygonRpc) continue;
      balance = await getEvmBalance(polygonRpc, w.gasAddress!);
    } else if (w.network === 'TRON') {
      balance = await getTrxBalance(w.gasAddress!);
    }
    // RPC unavailable — skip silently (fail-open; next scan retries)
    if (balance === null) continue;

    if (balance < threshold) {
      lowCount++;
      const unit = w.network === 'POLYGON' ? 'POL' : 'TRX';
      createNotification({
        merchantId: w.merchantId,
        type: 'CONVERSION_REVIEW',
        title: 'Gas wallet running low',
        message: `Your ${w.network} gas wallet holds ${balance.toFixed(w.network === 'TRON' ? 2 : 4)} ${unit} (below the ${threshold} ${unit} threshold). Forwards and refunds on ${w.network} will stall until you top it up. Send ${unit} to ${w.gasAddress}.`,
        dedupKey: `low_gas:${w.network}:${utcDay}`,
      }).catch((err) => console.error(`[GasMonitor] Failed to notify ${w.merchantId}:`, err));
    }
  }

  if (lowCount > 0) {
    console.warn(`[GasMonitor] ${lowCount} gas wallet(s) below threshold`);
  }
}
