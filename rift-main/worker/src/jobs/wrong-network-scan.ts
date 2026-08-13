/**
 * Wrong-network deposit detection (read-only).
 *
 * A customer can send an ERC-20 on the wrong EVM chain — e.g. USDC on Ethereum to
 * a Polygon invoice's deposit address. The same address exists on every EVM chain
 * but RIFT only monitors the invoice's network, so the funds sit undetected. This
 * scan checks each active EVM invoice's deposit address on the *other* EVM chain
 * for a stablecoin balance and records any hit as a WrongNetworkDeposit, so the
 * merchant can forward it to the exchange or refund the sender.
 *
 * Purely read-only: balanceOf + alchemy_getAssetTransfers. No funds move here.
 */
import { prisma } from '../lib/prisma.js';
import { getRpcUrl } from '../lib/evm-client.js';
import { getDustThreshold } from '../lib/dust-thresholds.js';

// ERC-20 stablecoin contracts per EVM chain (lowercased). USDC/USDT are 6-decimals.
const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ETHEREUM: {
    USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  },
  POLYGON: {
    USDC: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    USDT: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
  },
};
const DECIMALS = 6;
const LOOKBACK_DAYS = 14;
const MAX_CANDIDATES = 300;

const opposite = (network: string): 'ETHEREUM' | 'POLYGON' | null =>
  network === 'POLYGON' ? 'ETHEREUM' : network === 'ETHEREUM' ? 'POLYGON' : null;

/** Exact atomic→decimal string (no float). 10050000 @ 6 → "10.05". */
function atomicToDecimal(v: bigint, decimals: number): string {
  const s = v.toString().padStart(decimals + 1, '0');
  const intPart = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${intPart}.${frac}` : intPart;
}

async function rpc(network: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(getRpcUrl(network), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(`${method} (${network}): ${json.error.message}`);
  return json.result;
}

/** Live ERC-20 balance (atomic units as bigint). */
async function balanceOf(network: string, address: string, contract: string): Promise<bigint> {
  const data = '0x70a08231' + '000000000000000000000000' + address.slice(2).toLowerCase();
  const result = (await rpc(network, 'eth_call', [{ to: contract, data }, 'latest'])) as string;
  return result && result !== '0x' ? BigInt(result) : BigInt(0);
}

/** Most-recent incoming ERC-20 transfer of `contract` to `address` (sender + tx). */
async function latestIncoming(network: string, address: string, contract: string):
  Promise<{ from: string; hash: string } | null> {
  const result = (await rpc(network, 'alchemy_getAssetTransfers', [{
    fromBlock: '0x0', toBlock: 'latest', toAddress: address,
    contractAddresses: [contract], category: ['erc20'], order: 'desc', maxCount: '0xa',
  }])) as { transfers?: Array<{ from: string; hash: string }> };
  const t = result.transfers?.[0];
  return t ? { from: t.from, hash: t.hash } : null;
}

export async function scanWrongNetworkDeposits(): Promise<void> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 3600_000);
  // Active EVM invoices that haven't completed — the window where a wrong-network
  // send is plausible and still actionable.
  const candidates = await prisma.invoice.findMany({
    where: {
      network: { in: ['POLYGON', 'ETHEREUM'] },
      cryptoAsset: { in: ['USDC', 'USDT'] },
      depositAddress: { not: null },
      derivationIndex: { not: null },
      status: { in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID', 'EXPIRED'] },
      createdAt: { gte: since },
    },
    select: { id: true, merchantId: true, network: true, cryptoAsset: true, depositAddress: true, derivationIndex: true },
    take: MAX_CANDIDATES,
  });
  if (candidates.length === 0) return;

  let found = 0;
  for (const inv of candidates) {
    const wrong = opposite(inv.network!);
    const asset = inv.cryptoAsset!;
    const addr = inv.depositAddress!;
    if (!wrong) continue;
    const contract = TOKEN_CONTRACTS[wrong]?.[asset];
    if (!contract) continue;

    try {
      const bal = await balanceOf(wrong, addr, contract);
      if (bal <= BigInt(0)) continue;

      const human = atomicToDecimal(bal, DECIMALS); // exact decimal string
      if (Number(human) < Number(getDustThreshold(asset))) continue;

      // Identify the deposit tx (sender for refund, txHash for the unique key).
      const inc = await latestIncoming(wrong, addr, contract);
      if (!inc) continue; // balance present but no transfer record yet — pick it up next pass

      // Idempotent on (depositAddress, wrongNetwork, txHash).
      const existing = await prisma.wrongNetworkDeposit.findUnique({
        where: { depositAddress_wrongNetwork_txHash: { depositAddress: addr, wrongNetwork: wrong, txHash: inc.hash } },
        select: { id: true, status: true },
      });
      if (existing) {
        // Keep the recorded amount fresh while still awaiting a decision.
        if (existing.status === 'DETECTED') {
          await prisma.wrongNetworkDeposit.update({ where: { id: existing.id }, data: { amount: human } });
        }
        continue;
      }

      await prisma.wrongNetworkDeposit.create({
        data: {
          merchantId: inv.merchantId,
          invoiceId: inv.id,
          depositAddress: addr,
          derivationIndex: inv.derivationIndex!,
          wrongNetwork: wrong,
          expectedNetwork: inv.network!,
          asset,
          tokenContract: contract,
          amount: human,
          fromAddress: inc.from,
          txHash: inc.hash,
        },
      });
      found++;
      console.log(`[wrong-network] Detected ${human} ${asset} on ${wrong} at ${addr} (invoice ${inv.id}, expected ${inv.network})`);
    } catch (err) {
      // Per-address failure is non-fatal — try the rest, retry next cycle.
      console.warn(`[wrong-network] check failed for ${addr} on ${wrong}:`, err instanceof Error ? err.message : err);
    }
  }
  if (found > 0) console.log(`[wrong-network] scan recorded ${found} new deposit(s)`);
}
