/**
 * Crystal Blockchain API client for KYT (Know Your Transaction) screening.
 *
 * Server: https://apiexpert.crystalblockchain.com
 * Auth: X-Auth-Apikey header
 * Docs: /Instructions/Crystal Int API DOC.txt
 *
 * Usage:
 *   const result = await submitTransfer({ ... });
 *   if (result.status === 'ready') { check result.riskScore }
 *   else { poll with getTransfersByIds([result.transferId]) }
 */

const CRYSTAL_API_URL = 'https://apiexpert.crystalblockchain.com';
const CRYSTAL_TIMEOUT_MS = 15_000;

function getApiKey(): string {
  const key = process.env.CRYSTAL_API_KEY;
  if (!key) throw new Error('CRYSTAL_API_KEY not configured');
  return key;
}

export function isCrystalAvailable(): boolean {
  return !!process.env.CRYSTAL_API_KEY;
}

// ─── Types ───

export interface CrystalTransferResult {
  transferId: string;
  status: string;         // 'ready' | 'pending' | 'new' | 'missed' | 'failed' | 'update'
  riskScore: number | null;
  signals: Record<string, number> | null;
  riskyVolume: number | null;
  riskyVolumeFiat: number | null;
  flagged: string | null; // 'flag' | null
  alertGrade: string | null; // 'low' | 'medium' | 'high' | null
  counterparty: {
    name: string;
    type: string;
    riskScore: number;
  } | null;
  rawResponse: Record<string, unknown>;
}

// ─── API Methods ───

/**
 * Submit a transaction for KYT screening.
 * Direction is always 'deposit' — we're checking the SOURCE of incoming funds.
 *
 * Returns immediately with transfer status. If status is not 'ready',
 * poll with getTransfersByIds() until it becomes 'ready'.
 */
export async function submitTransfer(params: {
  txHash: string;
  depositAddress: string;
  currency: string;       // Crystal currency code: 'eth' | 'matic' | 'trx'
  tokenId: number;        // 0 for native, resolved token_id for tokens
  customerName: string;   // merchantId (non-PII identifier)
}): Promise<CrystalTransferResult> {
  const body: Record<string, unknown> = {
    tx: params.txHash,
    direction: 'deposit',
    address: params.depositAddress,
    name: params.customerName,
    currency: params.currency,
  };

  // token_id: 0 means native currency, can be omitted or set to 0
  if (params.tokenId > 0) {
    body.token_id = params.tokenId;
  }

  const response = await fetch(`${CRYSTAL_API_URL}/monitor/tx/add`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Auth-Apikey': getApiKey(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CRYSTAL_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Crystal API error ${response.status}: ${text}`);
  }

  const json = await response.json() as {
    data: Record<string, unknown>;
    meta: { error_code: number; error_message: string; calls_left: number; calls_used: number };
  };

  if (json.meta?.error_code && json.meta.error_code !== 0) {
    throw new Error(`Crystal API error: ${json.meta.error_message} (code: ${json.meta.error_code})`);
  }

  return parseTransferData(json.data);
}

/**
 * Get transfer results by IDs. Used to poll for pending/new/missed transfers.
 * Returns the latest status for each transfer.
 */
export async function getTransfersByIds(ids: string[]): Promise<CrystalTransferResult[]> {
  const response = await fetch(`${CRYSTAL_API_URL}/monitor/batch/txs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Auth-Apikey': getApiKey(),
    },
    body: JSON.stringify({
      filter: { id: ids },
      limit: ids.length,
    }),
    signal: AbortSignal.timeout(CRYSTAL_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Crystal API error ${response.status}: ${text}`);
  }

  const json = await response.json() as {
    data: Array<Record<string, unknown>>;
    meta: { error_code: number; error_message: string };
  };

  if (json.meta?.error_code && json.meta.error_code !== 0) {
    throw new Error(`Crystal API error: ${json.meta.error_message}`);
  }

  return (json.data || []).map(parseTransferData);
}

// ─── Internal ───

function parseTransferData(data: Record<string, unknown>): CrystalTransferResult {
  const counterpartyRaw = data.counterparty as Record<string, unknown> | null;

  return {
    transferId: String(data.id ?? ''),
    status: String(data.status ?? 'unknown'),
    riskScore: typeof data.riskscore === 'number' ? data.riskscore : null,
    signals: (data.signals as Record<string, number>) ?? null,
    riskyVolume: typeof data.risky_volume === 'number' ? data.risky_volume : null,
    riskyVolumeFiat: typeof data.risky_volume_fiat === 'number' ? data.risky_volume_fiat : null,
    flagged: typeof data.flagged === 'string' ? data.flagged : null,
    alertGrade: typeof data.alert_grade === 'string' ? data.alert_grade : null,
    counterparty: counterpartyRaw ? {
      name: String(counterpartyRaw.name ?? 'Unknown'),
      type: String(counterpartyRaw.type ?? 'unknown'),
      riskScore: typeof counterpartyRaw.riskscore === 'number' ? counterpartyRaw.riskscore : 0,
    } : null,
    rawResponse: data,
  };
}
