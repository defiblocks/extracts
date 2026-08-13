import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { deriveAddressFromXpub, deriveAddressFromTronXpub } from '@/lib/wallet';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import type { Network } from '@prisma/client';

const MAX_BATCH_SIZE = 50;

/**
 * POST /api/agent/addresses
 *
 * Agent pushes pre-generated deposit addresses for server-side verification.
 * The server verifies each address matches the registered xpub before accepting
 * it into the pool. This ensures the merchant's agent (which they control) is
 * the authority for address generation — RIFT only verifies.
 *
 * Body: {
 *   network: "ETHEREUM" | "POLYGON" | "TRON",
 *   addresses: [{ address: string, derivationIndex: number }, ...]
 * }
 */
export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit — reuse agentWrite (60/min per key)
  const rl = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const { merchantId } = agentAuth;

  let body: { network: string; addresses: { address: string; derivationIndex: number }[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { network: rawNetwork, addresses } = body;

  // Validate network
  const validNetworks = ['ETHEREUM', 'POLYGON', 'TRON'] as const;
  if (!rawNetwork || !validNetworks.includes(rawNetwork as typeof validNetworks[number])) {
    return NextResponse.json({ error: 'Invalid network' }, { status: 400 });
  }
  const network = rawNetwork as Network;

  if (!Array.isArray(addresses) || addresses.length === 0) {
    return NextResponse.json({ error: 'addresses array is required' }, { status: 400 });
  }

  if (addresses.length > MAX_BATCH_SIZE) {
    return NextResponse.json(
      { error: `Maximum ${MAX_BATCH_SIZE} addresses per batch` },
      { status: 400 }
    );
  }

  // Find the wallet for this specific network.
  // POLYGON has its own wallet record (auto-created during ETHEREUM registration).
  // Fall back to ETHEREUM wallet for POLYGON if POLYGON wallet doesn't exist yet (backwards compat).
  let wallet = await prisma.wallet.findFirst({
    where: { merchantId, type: 'invoice', network },
  });
  if (!wallet && network === 'POLYGON') {
    wallet = await prisma.wallet.findFirst({
      where: { merchantId, type: 'invoice', network: 'ETHEREUM' },
    });
  }

  if (!wallet || !wallet.xpub) {
    return NextResponse.json(
      { error: 'No wallet with xpub registered. Call register-wallet first.' },
      { status: 404 }
    );
  }

  // Reject any address with derivationIndex < wallet.addressIndex.
  // Existing merchants already have invoices at indices 0..addressIndex-1,
  // so re-accepting those would risk deposit address reuse.
  const minAllowedIndex = wallet.addressIndex;

  const isTron = network === 'TRON';
  const deriveAddress = isTron ? deriveAddressFromTronXpub : deriveAddressFromXpub;

  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;
  let highestIndex = -1;

  for (const entry of addresses) {
    const { address, derivationIndex } = entry;

    if (typeof address !== 'string' || typeof derivationIndex !== 'number' || derivationIndex < 0) {
      rejected++;
      continue;
    }

    // Reject indices that were already used by pre-migration server-derived invoices
    if (derivationIndex < minAllowedIndex) {
      rejected++;
      continue;
    }

    // Verify: derived address from xpub must match submitted address
    let expectedAddress: string;
    try {
      expectedAddress = deriveAddress(wallet.xpub, derivationIndex);
    } catch {
      rejected++;
      continue;
    }

    // Case-insensitive comparison for EVM (checksummed vs lowercase)
    const matches = isTron
      ? expectedAddress === address
      : expectedAddress.toLowerCase() === address.toLowerCase();

    if (!matches) {
      rejected++;
      continue;
    }

    // Try to insert (skip duplicates via unique constraint)
    try {
      await prisma.depositAddress.create({
        data: {
          merchantId,
          walletId: wallet.id,
          network,
          address: expectedAddress, // Store the server-verified form
          derivationIndex,
          status: 'available',
        },
      });
      accepted++;
      if (derivationIndex > highestIndex) {
        highestIndex = derivationIndex;
      }
    } catch (err: unknown) {
      // Unique constraint violation = duplicate
      if (err && typeof err === 'object' && 'code' in err && err.code === 'P2002') {
        duplicates++;
        if (derivationIndex > highestIndex) {
          highestIndex = derivationIndex;
        }
      } else {
        rejected++;
      }
    }
  }

  // Atomically advance wallet.addressIndex — only if the new value is higher.
  // Uses raw SQL to avoid TOCTOU race between concurrent push requests.
  if (highestIndex >= 0) {
    const newIndex = highestIndex + 1;
    await prisma.$executeRawUnsafe(
      `UPDATE "Wallet" SET "addressIndex" = GREATEST("addressIndex", $1), "updatedAt" = NOW() WHERE "id" = $2`,
      newIndex,
      wallet.id
    );
  }

  // Get current pool size
  const poolSize = await prisma.depositAddress.count({
    where: { merchantId, network, status: 'available' },
  });

  return NextResponse.json({
    accepted,
    rejected,
    duplicates,
    poolSize,
  });
}

/**
 * GET /api/agent/addresses
 *
 * Returns address pool status per network so the agent knows when to top up.
 */
export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit — separate internal (address pool top-up) from UI
  const isInternal = request.headers.get('x-agent-source') === 'internal';
  const limiter = isInternal ? rateLimiters.agentInternal : rateLimiters.agentPoll;
  const rl = await checkRateLimit(limiter, agentAuth.keyId);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const { merchantId } = agentAuth;

  // Get counts grouped by network and status
  const counts = await prisma.depositAddress.groupBy({
    by: ['network', 'status'],
    where: { merchantId },
    _count: true,
  });

  // Get max derivation index per network (to know where to continue)
  const maxIndices = await prisma.depositAddress.groupBy({
    by: ['network'],
    where: { merchantId },
    _max: { derivationIndex: true },
  });

  // Get wallet.addressIndex per network to respect pre-migration indices.
  // For existing merchants, wallet.addressIndex may be > 0 even if the
  // DepositAddress table is empty (addresses 0..N-1 were server-derived).
  const wallets = await prisma.wallet.findMany({
    where: { merchantId, type: 'invoice' },
    select: { network: true, addressIndex: true },
  });
  const walletIndexMap: Record<string, number> = {};
  for (const w of wallets) {
    walletIndexMap[w.network] = w.addressIndex;
  }
  // Fallback: if POLYGON wallet doesn't exist yet, use ETHEREUM's addressIndex
  if (!walletIndexMap['POLYGON'] && walletIndexMap['ETHEREUM']) {
    walletIndexMap['POLYGON'] = walletIndexMap['ETHEREUM'];
  }

  // Build response per network
  const networks: Network[] = ['ETHEREUM', 'POLYGON', 'TRON'];
  const pools: Record<string, { available: number; used: number; total: number; nextIndex: number }> = {};

  for (const net of networks) {
    const available = counts.find(c => c.network === net && c.status === 'available')?._count ?? 0;
    const used = counts.find(c => c.network === net && c.status === 'used')?._count ?? 0;
    const total = available + used;
    const maxIdx = maxIndices.find(m => m.network === net)?._max?.derivationIndex;
    const walletIdx = walletIndexMap[net] ?? 0;
    // nextIndex = max of (highest pool index + 1, wallet.addressIndex)
    // This ensures we never re-propose indices that were used pre-migration.
    const nextIndex = Math.max(maxIdx != null ? maxIdx + 1 : 0, walletIdx);

    // Always include a network if it has pool entries OR a configured wallet.
    // Without this, an empty pool for POLYGON (which shares the EVM wallet)
    // would be omitted — causing the agent to fall back to index 0 and get
    // every address rejected because wallet.addressIndex is already advanced.
    if (total > 0 || walletIdx > 0) {
      pools[net] = { available, used, total, nextIndex };
    }
  }

  return NextResponse.json({ pools });
}
