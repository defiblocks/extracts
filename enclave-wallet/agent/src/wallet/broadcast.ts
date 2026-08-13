/**
 * Raw transaction broadcast functions for EVM and TRON.
 *
 * Used by the enclave signing path: the enclave returns signed raw tx bytes,
 * the agent broadcasts them to the network without needing any private keys.
 */
import { JsonRpcProvider } from 'ethers';

export interface BroadcastResult {
  txHash: string;
}

/**
 * Broadcast a signed EVM transaction (hex-encoded RLP bytes).
 * Uses eth_sendRawTransaction RPC method.
 */
export async function broadcastEvmTx(
  rawTx: string,
  rpcUrl: string,
): Promise<BroadcastResult> {
  const provider = new JsonRpcProvider(rpcUrl);
  // Ensure 0x prefix — enclave returns hex without it
  const prefixed = rawTx.startsWith('0x') ? rawTx : `0x${rawTx}`;
  const txResponse = await provider.broadcastTransaction(prefixed);
  return { txHash: txResponse.hash };
}

/**
 * Broadcast a signed TRON transaction.
 * The `rawTx` from the enclave is hex-encoded protobuf (Transaction message).
 * TronGrid expects /wallet/broadcasthex with hex, or /wallet/broadcasttransaction with JSON.
 * We use /wallet/broadcasthex which accepts raw hex directly.
 */
export async function broadcastTronTx(
  rawTx: string,
  rpcUrl: string,
): Promise<BroadcastResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  const apiKey = process.env.TRONGRID_API_KEY;
  if (apiKey) {
    headers['TRON-PRO-API-KEY'] = apiKey;
  }

  const res = await fetch(`${rpcUrl}/wallet/broadcasthex`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ transaction: rawTx }),
    // Bound the broadcast: a stalled socket would otherwise hang the forward
    // after signing. Safe to abort — the executor persists signedRawTx and
    // idempotently rebroadcasts on retry.
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`TRON broadcast failed (${res.status}): ${text}`);
  }

  const result = await res.json() as {
    result?: boolean;
    txid?: string;
    code?: string;
    message?: string;
  };

  if (!result.result) {
    // TRON returns `message` hex-encoded for some errors but PLAIN TEXT for
    // others (e.g. "Contract validate error : ... balance is not sufficient.").
    // Blindly hex-decoding the plain-text form mangled it to empty, losing the
    // actual reason. Decode only when it actually looks like hex; otherwise use
    // the message as-is.
    const rawMsg = result.message || '';
    const looksHex = rawMsg.length > 0 && rawMsg.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(rawMsg);
    const decoded = looksHex ? Buffer.from(rawMsg, 'hex').toString('utf-8').replace(/\0/g, '').trim() : '';
    const msg = decoded || rawMsg || result.code || 'Unknown TRON broadcast error';
    console.error(`[TRON broadcast] Rejected — code: ${result.code}, message: ${msg}, raw: ${JSON.stringify(result)}`);
    throw new Error(`TRON broadcast rejected: ${msg}`);
  }

  if (!result.txid) {
    throw new Error('TRON broadcast succeeded but no txid returned');
  }

  return { txHash: result.txid };
}
