import { NextResponse } from 'next/server';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { prisma } from '@/lib/prisma';

/**
 * POST /api/internal/backfill-tx
 *
 * Backfill a missed on-chain payment into the invoice/payment tables by tx hash.
 * This is needed when a webhook was not delivered or the handler failed but still returned 200.
 *
 * Security: protected by INTERNAL_API_SECRET header.
 */

const schema = z.object({
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  network: z.enum(['ETHEREUM', 'POLYGON']),
});

const TRANSFER_TOPIC0 =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Keep in sync with src/app/api/webhooks/alchemy/route.ts and src/lib/alchemy.ts
const TOKEN_TO_ASSET: Record<'ETHEREUM' | 'POLYGON', Record<string, 'USDC' | 'USDT'>> = {
  ETHEREUM: {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
  },
  POLYGON: {
    '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': 'USDC',
    '0xc2132d05d31c914a87c6611c10748aeb04b58e8f': 'USDT',
  },
};

function hexToAddress(topic: string): string {
  // topic is 0x + 64 hex chars. Address is last 40 hex chars.
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function hexToBigInt(hex: string): bigint {
  return BigInt(hex);
}

function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: string }).code === 'P2002'
  );
}

/**
 * Create a Payment record with retry-safe eventIndex allocation.
 * On P2002 (eventIndex collision from concurrent batch-tx processing),
 * retries with a fresh count. Returns null if it's a true duplicate.
 */
async function createPaymentWithRetry(
  txHash: string,
  invoiceId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const eventIndex = await prisma.payment.count({ where: { txHash } });
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return await prisma.payment.create({ data: { ...data, eventIndex } as any });
    } catch (error: unknown) {
      // isOverpayment partial unique index conflict — demote and retry
      const pErr = error as { code?: string; meta?: { target?: string[] } };
      if (pErr.code === 'P2002' &&
          pErr.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique') &&
          data.isOverpayment) {
        data.isOverpayment = false;
        continue;
      }
      if (isPrismaUniqueViolation(error)) {
        const existing = await prisma.payment.findFirst({ where: { txHash, invoiceId } });
        if (existing) return null;
        continue;
      }
      throw error;
    }
  }
  // After loop exhaustion — check if a parallel process created the payment
  const finalCheck = await prisma.payment.findFirst({ where: { txHash, invoiceId } });
  if (finalCheck) return null; // parallel process created it — idempotent
  throw new Error(`[createPaymentWithRetry] Exhausted retries for txHash=${txHash} invoiceId=${invoiceId} — payment NOT recorded`);
}

async function jsonRpc(
  network: 'ETHEREUM' | 'POLYGON',
  method: string,
  params: unknown[]
): Promise<unknown> {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY not set');

  const rpcUrl =
    network === 'POLYGON'
      ? `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`
      : `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;

  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

  const data = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (!res.ok || data.error) {
    throw new Error(`RPC ${method} failed: ${data.error?.message || res.status}`);
  }
  return data.result;
}

export async function POST(request: Request) {
  const internalSecret = process.env.INTERNAL_API_SECRET;
  if (!internalSecret) {
    return NextResponse.json({ error: 'INTERNAL_API_SECRET not configured' }, { status: 503 });
  }
  const authHeader = request.headers.get('x-internal-secret');
  if (authHeader !== internalSecret) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid data', details: parsed.error.issues }, { status: 400 });
  }

  const { txHash, network } = parsed.data;

  // Fast path: if any payment with this txHash exists, check more carefully after finding the invoice.
  const existingGlobal = await prisma.payment.findFirst({ where: { txHash } });
  if (existingGlobal) {
    return NextResponse.json({ success: true, alreadyRecorded: true, paymentId: existingGlobal.id });
  }

  // Fetch receipt for logs (ERC-20) and tx for native value/to.
  const receipt = (await jsonRpc(network, 'eth_getTransactionReceipt', [txHash])) as null | {
    status?: string;
    logs?: Array<{ address: string; topics: string[]; data: string }>;
    blockNumber?: string;
  };
  if (!receipt) {
    return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
  }

  // Find an ERC-20 transfer to an invoice deposit address for a known token.
  const logs = receipt.logs ?? [];
  for (const log of logs) {
    const contract = log.address?.toLowerCase?.() ?? '';
    const token = TOKEN_TO_ASSET[network][contract];
    if (!token) continue;
    if (!log.topics || log.topics.length < 3) continue;
    if ((log.topics[0] || '').toLowerCase() !== TRANSFER_TOPIC0) continue;

    const fromAddress = hexToAddress(log.topics[1]);
    const toAddress = hexToAddress(log.topics[2]);

    const invoice = await prisma.invoice.findFirst({
      where: {
        depositAddress: { equals: toAddress, mode: 'insensitive' },
        network,
      },
      include: { merchant: true, payments: true },
    });
    if (!invoice) continue;

    const decimals = token === 'USDT' || token === 'USDC' ? 6 : 18;
    const raw = hexToBigInt(log.data);
    const amount = new Decimal(raw.toString()).div(new Decimal(10).pow(decimals));

    // If asset mismatches (shouldn't for USDT/USDC invoices), we still record it as refund-pending via the normal path.
    // For backfill we keep it simple: only record matching asset.
    if (token !== invoice.cryptoAsset) {
      return NextResponse.json(
        { error: `Asset mismatch: invoice expects ${invoice.cryptoAsset}, tx is ${token}` },
        { status: 409 }
      );
    }

    const networkConfig = await prisma.networkConfig.findUnique({ where: { network } });
    const requiredConfs = networkConfig?.requiredConfirmations || 12;

    const expectedAmount = invoice.cryptoAmount || new Decimal(0);
    const totalReceived = invoice.payments.reduce((sum, p) => sum.plus(p.amount), new Decimal(0));
    const newTotal = totalReceived.plus(amount);

    const isExpired = new Date() > invoice.expiresAt;
    const gracePeriodMs = 5 * 60 * 1000;
    const isWithinGrace = new Date().getTime() - invoice.expiresAt.getTime() < gracePeriodMs;
    const isLatePayment = isExpired && !isWithinGrace;

    const isStablecoin = ['USDC', 'USDT'].includes(invoice.cryptoAsset);
    const tolerancePercent = isStablecoin ? 0.5 : 1.0;
    const minAcceptable = expectedAmount.times(1 - tolerancePercent / 100);
    const maxAcceptable = expectedAmount.times(1 + tolerancePercent / 100);

    const isPartial = newTotal.lt(minAcceptable);
    const isOverpayment = newTotal.gt(maxAcceptable);
    const excessAmount = isOverpayment ? newTotal.minus(expectedAmount) : null;

    const payment = await createPaymentWithRetry(txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      fromAddress,
      amount,
      asset: token,
      network,
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial,
      isOverpayment,
      isLatePayment,
      excessAmount,
    });

    if (!payment) {
      return NextResponse.json({ success: true, alreadyRecorded: true });
    }

    // For backfill we keep the same invoice status rules as the webhook handler.
    let newStatus = invoice.status;
    let shortfallAmount: Decimal | null = null;
    if (isLatePayment) newStatus = 'EXPIRED';
    else if (isOverpayment) newStatus = 'OVERPAID';
    else if (isPartial) {
      newStatus = 'PARTIALLY_PAID';
      shortfallAmount = expectedAmount.minus(newTotal);
    } else newStatus = 'PAID';

    await prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        status: newStatus,
        totalReceived: newTotal,
        excessAmount: isOverpayment ? excessAmount : undefined,
        shortfallAmount: isPartial ? shortfallAmount : undefined,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.backfilled',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          amount: amount.toString(),
          asset: token,
          newInvoiceStatus: newStatus,
          network,
        },
        severity: 'warning',
      },
    });

    return NextResponse.json({ success: true, paymentId: payment.id, invoiceId: invoice.id, newInvoiceStatus: newStatus });
  }

  return NextResponse.json(
    { error: 'No supported transfer found in transaction logs for a known invoice deposit address' },
    { status: 404 }
  );
}

