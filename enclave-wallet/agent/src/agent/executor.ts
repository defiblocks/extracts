import type { AgentTask, AgentStatus, RiftApiClient, ForwardCompleteData } from './api-client';
// All signing goes through the enclave. Only withGasLock is still used — the
// fundGas* helpers and local sendNativeToken/sendErc20Token/sweepNativeToken
// family were removed with the Pillar 4 local-signing wipe.
import { withGasLock } from './gas-manager';
import { getTokenDecimals, getErc20Balance, getNativeBalance } from '../wallet/signer';
import { WhiteBitAgentClient } from '../vasp/whitebit-client';
import { CoinmaniaAgentClient, makeCoinmaniaSignRequest } from '../vasp/coinmania-client';
import { addTransferLedgerEntry, clearTaskState, getExchangeConfig, getTaskState, getSpentTodayUtcAtomic, getTransferPolicy, isConversionEnabled, upsertTaskState } from '../config/store';
import { Contract, JsonRpcProvider, formatEther, parseUnits, formatUnits } from 'ethers';
import { randomUUID } from 'crypto';
import { sanitizeForLog } from './log-utils';
// Tron read helpers only. sendTrc20/sendTrx were removed alongside the
// recoverGasDust function that called them (dead code in enclave-only mode).
import { getTrc20Balance, getTrxBalance, isAccountActivated, estimateNativeTrxFee, waitForConfirmation as waitForTronConfirmation, estimateEnergy } from '../wallet/tron-signer';
import type { EnclaveSigner } from '../enclave/enclave-signer';
import type { Network as EnclaveNetwork } from '../enclave/types';
import {
  enclaveSendNativeToken,
  enclaveSweepNativeToken,
  enclaveSendErc20Token,
  enclaveSendTrx,
  enclaveSendTrc20,
  enclaveFundGas,
} from '../enclave/executor-bridge';
import { broadcastEvmTx, broadcastTronTx } from '../wallet/broadcast';

// Agent is enclave-only: all signing goes through the Nitro enclave via
// vsock. A module-level startup guard in the server boot refuses to run
// unless RIFT_ENCLAVE_MODE=1, so every code path below can assume the
// enclaveSigner exists or is a fixable operational problem.

/** Map task network string to enclave Network type. */
function toEnclaveNetwork(network: string): EnclaveNetwork {
  switch (network.toUpperCase()) {
    case 'ETHEREUM': return 'ethereum';
    case 'POLYGON': return 'polygon';
    case 'TRON': return 'tron';
    default: throw new Error(`Unknown network: ${network}`);
  }
}

export type ProgressCallback = (log: ExecutionLog) => void;

export class TaskCancelledError extends Error {
  constructor() {
    super('Task cancelled by user');
    this.name = 'TaskCancelledError';
  }
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TaskCancelledError();
}

export interface ExecutionLog {
  taskId: string;
  type: 'forward' | 'refund' | 'fiat-withdraw';
  status: 'success' | 'error' | 'waiting' | 'progress';
  message: string;
  txHashes?: Record<string, string>;
  network?: string; // 'ETHEREUM' | 'POLYGON' | 'TRON' — for block explorer links (null for fiat-withdraw)
  timestamp: string;
}

/**
 * Execute a single task (forward or refund).
 *
 * Enclave-only: the EnclaveSigner delegates signing to the Nitro Enclave via
 * vsock. The local-HDNodeWallet path was removed with the Pillar 4 wipe — the
 * agent never holds private keys. It fetches chain state
 * (nonce, gas, TRON block refs) from RPC, builds a proposal, sends to the
 * enclave, receives signed raw tx bytes, and broadcasts to the network.
 */
export async function executeTask(
  task: AgentTask,
  status: AgentStatus,
  apiClient: RiftApiClient,
  rpcUrls: Record<string, string>,
  enclaveSigner: EnclaveSigner,
  signal?: AbortSignal,
  onProgress?: ProgressCallback,
  // Live enclave TOTP for cosign-authorized refunds (Pillar 8). Supplied only
  // by the DeFi Tracker refund-authorization endpoint — never by the poller,
  // which no longer auto-executes cosign refunds.
  totpCode?: string,
): Promise<ExecutionLog> {

  // fiat-withdraw tasks have no on-chain network — they hit WhiteBIT
  // exclusively. Skip the RPC URL check (which is irrelevant) by routing
  // ahead of it.
  if (task.type === 'fiat-withdraw') {
    try {
      return await executeFiatWithdraw(task, enclaveSigner, apiClient);
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : 'Unknown error';
      // fiat-withdraw failures are reported via the dedicated /complete
      // schema (phase: 'submit', success: false). The error already
      // surfaced through executeFiatWithdraw's logEntry path, but if we
      // got here something escaped — mark transient so the next poll retries.
      return logEntry(task, 'error', rawMessage);
    }
  }

  const rpcUrl = task.network ? rpcUrls[task.network] : undefined;
  if (!rpcUrl) {
    return logError(task, `No RPC URL configured for network ${task.network ?? '<unknown>'}`);
  }

  try {
    if (task.type === 'forward') {
      return await executeForwardEnclave(task, enclaveSigner, status, apiClient, rpcUrl, signal, onProgress);
    } else {
      return await executeRefundEnclave(task, enclaveSigner, status, apiClient, rpcUrl, signal, onProgress, totpCode);
    }
  } catch (error) {
    // TaskCancelledError: user dismissed — log silently, don't report to server
    if (error instanceof TaskCancelledError) {
      return logEntry(task, 'error', 'Task dismissed');
    }

    const rawMessage = error instanceof Error ? error.message : 'Unknown error';

    // Only report permanent errors to the server (marks task as failed).
    // Transient errors (gas, RPC, balance) are logged locally and the agent retries next poll.
    const isPermanent = rawMessage.includes('Address mismatch')
      || rawMessage.includes('missing derivationIndex')
      || rawMessage.startsWith('Transfer policy:')
      || rawMessage.startsWith('COINMANIA_FORBIDDEN:')
      || rawMessage.startsWith('WHITEBIT_FORBIDDEN:')
      || rawMessage.startsWith('DEPOSIT_FAILED:')
      || rawMessage.startsWith('DEPOSIT_HELD:')
      || rawMessage.includes('Deposit canceled/rejected')
      || rawMessage.includes('Deposit below minimum');
    if (isPermanent) {
      const code = rawMessage.startsWith('Transfer policy:') ? 'POLICY'
        : rawMessage.startsWith('COINMANIA_FORBIDDEN:') ? 'COINMANIA_FORBIDDEN'
        : rawMessage.startsWith('WHITEBIT_FORBIDDEN:') ? 'WHITEBIT_FORBIDDEN'
        : rawMessage.startsWith('DEPOSIT_FAILED:') ? 'DEPOSIT_FAILED'
        : rawMessage.startsWith('DEPOSIT_HELD:') ? 'DEPOSIT_HELD'
        : rawMessage.includes('Deposit canceled/rejected') ? 'DEPOSIT_REJECTED'
        : rawMessage.includes('Deposit below minimum') ? 'DEPOSIT_BELOW_MINIMUM'
        : 'ADDRESS_MISMATCH';
      // Extract structured provider error for diagnostics
      const providerError = extractProviderError(rawMessage);
      const cleanMessage = toUserFacingErrorMessage(rawMessage, { network: task.network, asset: task.asset });
      await apiClient.failTask(task.id, cleanMessage, code, providerError).catch(() => {});
    }

    // Refund against an empty deposit address: transient by classification
    // (balance could still arrive), so it was retried FOREVER — a refund on
    // an already-swept address showed "pending" in the dashboard
    // indefinitely with no alert. Count consecutive empty-balance attempts
    // in persisted task state; after 5, report permanent failure
    // (NO_BALANCE is in the server's permanentErrors list → refund marked
    // failed + REFUND_FAILED notification fires).
    const isNoBalance = rawMessage.includes('Insufficient balance for refund sweep')
      || rawMessage.includes('Insufficient balance for sweep')
      || rawMessage.includes('TRX balance is zero')
      || rawMessage.includes('TRX balance too low to cover fee')
      || rawMessage.includes('Zero balance at deposit address')
      // Token refunds sweep the live balance — an empty address yields a
      // zero-amount proposal the enclave rejects with this message.
      || rawMessage.includes('Amount must be positive');
    if (task.type === 'refund' && isNoBalance && !isPermanent) {
      try {
        // Rate-limit the counter to one count per minute: the poller
        // retries every ~10s, and a refund can legitimately be served
        // moments before the funds finish confirming (5-min fallback
        // gate). 5 counted attempts therefore spans ≥5 minutes.
        const st = getTaskState(task.id);
        const lastAt = st?.noBalanceLastAt ? Date.parse(st.noBalanceLastAt) : 0;
        if (Date.now() - lastAt >= 60_000) {
          const attempts = (st?.noBalanceAttempts ?? 0) + 1;
          upsertTaskState(task.id, { type: 'refund', noBalanceAttempts: attempts, noBalanceLastAt: new Date().toISOString() });
          if (attempts >= 5) {
            const cleanMessage = toUserFacingErrorMessage(rawMessage, { network: task.network, asset: task.asset });
            await apiClient.failTask(
              task.id,
              `Deposit address is empty (checked ${attempts} times over 5+ minutes) — the funds were already moved. ${cleanMessage}`,
              'NO_BALANCE',
            ).catch(() => {});
            return logEntry(task, 'error', `Refund failed permanently: deposit address empty after ${attempts} checks`);
          }
        }
      } catch { /* store locked — plain transient retry below */ }
    }

    // Detect expected transient states that are progress, not errors
    const isWaiting = isExpectedWaitingState(rawMessage);
    const friendly = isWaiting
      ? toWaitingMessage(rawMessage)
      : toUserFacingErrorMessage(rawMessage, { network: task.network, asset: task.asset });
    return logEntry(task, isWaiting ? 'waiting' : 'error', friendly);
  }
}

/**
 * Create an exchange client from the agent's stored credentials.
 * Returns null if the provider is not configured.
 */
type ExchangeClient = {
  createDepositAddress: (asset: string, network: string) => Promise<{ address: string }>;
  approveConversion: (sourceAsset: string, amount: string, targetAsset: string, network?: string, hopState?: { hop1OrderId?: string; hop1Market?: string; hop1Received?: string; hop2OrderId?: string; hop2Market?: string }, onHopProgress?: (state: { hop1OrderId?: string; hop1Market?: string; hop1Received?: string; hop2OrderId?: string; hop2Market?: string }) => void, lockedRates?: { hop1Rate?: string; hop2Rate?: string }, floorRates?: { hop1Rate?: string; hop2Rate?: string }) => Promise<{ conversionId: string; estimatedFiatAmount?: string; partial?: boolean; partialNote?: string }>;
  getConversionStatus?: (conversionId: string) => Promise<{ status: 'PENDING' | 'CONVERTING' | 'COMPLETED' | 'FAILED'; toAmount?: string }>;
  getDepositStatus?: (asset: string, txHash: string) => Promise<{ credited: boolean; amount: string; confirmations?: { actual: number; required: number }; failed?: boolean; failReason?: string; held?: boolean; holdReason?: string; rawStatus?: number } | null>;
  transferToTradeAccount?: (asset: string, amount: string) => Promise<void>;
  transferFromTradeAccount?: (asset: string, amount: string) => Promise<void>;
  getTradeBalance?: (asset: string) => Promise<string>;
  getAssetBalance?: (asset: string, network?: string) => Promise<string>;
  getMinDeposit?: (asset: string, network: string) => Promise<number | null>;
};

/**
 * Withhold a forward whose amount is below the exchange's minimum deposit.
 * Sub-minimum deposits are received on-chain but NEVER CREDITED by the
 * exchange (e.g. WhiteBIT status 22) — the coins end up in limbo at the
 * exchange's address. Better to fail the task BEFORE broadcasting so the
 * funds stay at the seed-controlled deposit address.
 *
 * FAIL-OPEN on unknown limits (provider without a limits API, or the
 * public endpoint being down) — the post-forward status-22 detection
 * remains the backstop. The thrown message contains "Deposit below
 * minimum" so the task-error classifier reports it as a permanent
 * failure (code DEPOSIT_BELOW_MINIMUM) instead of retrying forever.
 */
async function assertAboveExchangeMinDeposit(
  exchangeClient: ExchangeClient,
  asset: string,
  network: string,
  amount: string | undefined | null,
): Promise<void> {
  if (!amount || !exchangeClient.getMinDeposit) return;
  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt <= 0) return;
  const min = await exchangeClient.getMinDeposit(asset, network).catch(() => null);
  if (min !== null && amt < min) {
    throw new Error(
      `Deposit below minimum: forwarding ${amount} ${asset} is under the exchange minimum deposit of ${min} ${asset} — `
      + `withheld before broadcast; funds remain at the deposit address`
    );
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

// ~1.5 hours of exponential backoff before giving up
const MAX_CONVERSION_RETRIES = 20;

function conversionBackoffMs(attempt: number): number {
  // 10s, 20s, 40s, 80s, ... capped to 5 minutes
  const exp = Math.pow(2, clamp(attempt, 0, 10));
  return clamp(10_000 * exp, 10_000, 5 * 60_000);
}

const NATIVE_TOKEN_NAME: Record<string, string> = {
  ETHEREUM: 'ETH',
  POLYGON: 'POL',
  TRON: 'TRX',
};

/**
 * Extract structured provider error info from an error message for server-side diagnostics.
 */
function extractProviderError(raw: string): { provider?: string; httpStatus?: number; body?: string; endpoint?: string } | undefined {
  // Pattern: "Coinmania API POST /path failed: 400 {body}" or "COINMANIA_FORBIDDEN: msg"
  const coinmaniaMatch = raw.match(/Coinmania API (\w+) (\/\S+) failed: (\d+)\s*(.*)/);
  if (coinmaniaMatch) {
    return {
      provider: 'coinmania',
      endpoint: `${coinmaniaMatch[1]} ${coinmaniaMatch[2]}`,
      httpStatus: parseInt(coinmaniaMatch[3], 10),
      body: coinmaniaMatch[4]?.slice(0, 500),
    };
  }
  if (raw.startsWith('COINMANIA_FORBIDDEN:')) {
    return { provider: 'coinmania', body: raw.slice(20).trim().slice(0, 500) };
  }
  // Pattern: "WhiteBIT API error: ..." or "WHITEBIT_FORBIDDEN: msg"
  const whitebitMatch = raw.match(/WhiteBIT.*?(\d{3})\s*(.*)/);
  if (whitebitMatch) {
    return {
      provider: 'whitebit',
      httpStatus: parseInt(whitebitMatch[1], 10),
      body: whitebitMatch[2]?.slice(0, 500),
    };
  }
  if (raw.startsWith('WHITEBIT_FORBIDDEN:')) {
    return { provider: 'whitebit', body: raw.slice(19).trim().slice(0, 500) };
  }
  return undefined;
}

function toUserFacingErrorMessage(raw: string, context?: { network?: string; asset?: string }): string {
  const s = String(raw || '').trim();
  if (!s) return 'Unknown error';
  if (s.startsWith('COINMANIA_FORBIDDEN:')) return s.replace(/^COINMANIA_FORBIDDEN:\s*/, '');
  if (s.startsWith('WHITEBIT_FORBIDDEN:')) return s.replace(/^WHITEBIT_FORBIDDEN:\s*/, '');
  if (s.startsWith('DEPOSIT_FAILED:')) return s.replace(/^DEPOSIT_FAILED:\s*/, '');
  if (s.startsWith('DEPOSIT_HELD:')) return s.replace(/^DEPOSIT_HELD:\s*/, '');

  const nativeToken = context?.network ? (NATIVE_TOKEN_NAME[context.network] || context.network) : 'native token';

  // Ethers.js INSUFFICIENT_FUNDS — gas wallet can't afford gas for the transaction
  if (s.includes('INSUFFICIENT_FUNDS') || s.includes('insufficient funds for intrinsic transaction cost')) {
    // Try to extract balance and cost from ethers error
    const balMatch = s.match(/balance (\d+)/);
    const costMatch = s.match(/tx cost (\d+)/);
    if (balMatch && costMatch) {
      const balance = Number(BigInt(balMatch[1])) / 1e18;
      const cost = Number(BigInt(costMatch[1])) / 1e18;
      const shortfall = cost - balance;
      return `Insufficient ${nativeToken} for gas. Have ${balance.toFixed(4)} ${nativeToken}, need ${cost.toFixed(4)} ${nativeToken} (short ${shortfall.toFixed(4)} ${nativeToken}). Top up the gas wallet.`;
    }
    return `Insufficient ${nativeToken} for transaction gas. Top up the gas wallet with ${nativeToken}.`;
  }

  // Gas wallet specific errors from gas-manager.ts
  if (s.includes('Gas wallet') && s.includes('insufficient balance')) {
    return `Gas wallet has insufficient ${nativeToken}. ${s.replace(/^Gas wallet \S+ has insufficient balance:\s*/, 'Balance: ')}. Top up the gas wallet.`;
  }

  // Insufficient balance for sweep (native token forward)
  if (s === 'Insufficient balance for sweep' || s === 'Insufficient balance for refund sweep') {
    return `Insufficient ${nativeToken} balance at deposit address to cover transaction + gas.`;
  }
  if (s.startsWith('Insufficient balance for sweep.')) {
    return s.replace('Insufficient balance for sweep.', `Insufficient ${nativeToken} at deposit address.`);
  }

  // Transaction reverted (including raw ethers.js CALL_EXCEPTION)
  if (s.startsWith('Transaction reverted:') || s.startsWith('Forward transaction reverted:') || s.startsWith('Refund transaction reverted:')) {
    return `Transaction reverted on-chain. ${s}`;
  }
  if (s.includes('transaction execution reverted') || s.includes('CALL_EXCEPTION')) {
    // Extract tx hash from the receipt if available
    const hashMatch = s.match(/"hash":\s*"(0x[a-f0-9]{10,})"/i);
    const txShort = hashMatch ? ` (${hashMatch[1].slice(0, 14)}...)` : '';
    return `Transaction reverted on-chain${txShort}. The destination address may not accept native token transfers.`;
  }

  // Nonce errors
  if (s.includes('NONCE_EXPIRED') || s.includes('nonce has already been used')) {
    return 'Transaction nonce conflict — a previous transaction is still pending. Will retry.';
  }

  // TRON / TronWeb errors
  if (s.includes('BANDWITH_ERROR') || s.includes('BANDWIDTH_ERROR')) {
    return 'Insufficient TRON bandwidth. The gas wallet may need more TRX for bandwidth/energy.';
  }
  // TRON node "balance is not sufficient" on a TransferContract — almost always
  // the gas wallet being short when funding the deposit address (the transferred
  // amount + the ~1 TRX account-creation fee for an unactivated address). Map it
  // to an actionable gas-wallet message before the generic CONTRACT_VALIDATE catch.
  if (s.includes('balance is not sufficient')) {
    return 'Gas wallet has insufficient TRX to fund the deposit address (transfer amount + ~1 TRX account-creation fee for a new address). Top up the gas wallet with TRX.';
  }
  if (s.includes('CONTRACT_VALIDATE_ERROR')) {
    return 'TRON contract validation failed. The destination may not accept this token, or there is insufficient energy.';
  }
  if (s.includes('ENERGY_NOT_ENOUGH') || s.includes('energy is not sufficient')) {
    return 'Insufficient TRON energy for this transfer. Top up the gas wallet with TRX.';
  }
  if (s.includes('AccountNotFoundException') || s.includes('Account not found')) {
    return 'TRON account does not exist on-chain. Send a small TRX amount first to activate it.';
  }

  // RPC / network errors
  if (s.includes('NETWORK_ERROR') || s.includes('could not detect network')) {
    return `Network error connecting to ${context?.network || 'blockchain'}. Will retry.`;
  }
  if (s.includes('TIMEOUT') || s.includes('timeout')) {
    return `RPC request timed out on ${context?.network || 'blockchain'}. Will retry.`;
  }

  // Collapse verbose provider errors into the key reason when possible.
  const m = s.match(/"message"\s*:\s*"([^"]+)"/);
  if (m?.[1]) return m[1];
  return s;
}

function createExchangeClient(providerId: string | undefined, enclaveSigner?: EnclaveSigner): ExchangeClient | null {
  const provider = (providerId || 'whitebit').toLowerCase();
  const config = getExchangeConfig(provider);
  if (!config || !config.apiKey) return null;

  if (provider === 'whitebit') {
    // Enclave signer required — all HMAC signing goes through enclave
    if (!enclaveSigner) return null;
    return new WhiteBitAgentClient({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      payoutProfileId: config.payoutProfileId,
      enclaveSigner,
    });
  }

  if (provider === 'coinmania') {
    // Phase 2: when request-signing is enabled, sign inside the enclave.
    // Requires an enclave signer; without one we cannot sign, so refuse
    // rather than send unsigned requests that the exchange would reject.
    if (config.signingEnabled) {
      if (!enclaveSigner) return null;
      return new CoinmaniaAgentClient({
        apiBaseUrl: config.apiBaseUrl,
        apiKey: config.apiKey,
        signRequest: makeCoinmaniaSignRequest(enclaveSigner),
      });
    }
    return new CoinmaniaAgentClient({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
    });
  }

  return null;
}

function utcDayString(d: Date = new Date()): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function policyKey(asset: string, network: string): string {
  return `${asset.toUpperCase()}:${network.toUpperCase()}`;
}

function decimalsForAsset(asset: string): number {
  const a = asset.toUpperCase();
  if (a === 'USDT' || a === 'USDC' || a === 'TRX') return 6;
  return 18; // ETH/MATIC and default
}

function tryParseAtomic(amount: string, decimals: number): bigint | null {
  try {
    return parseUnits(amount, decimals);
  } catch {
    return null;
  }
}

async function enforceTransferPolicy(args: {
  type: 'forward' | 'refund';
  providerId?: string;
  asset: string;
  network: string;
  amount: string;
  toAddress: string;
}): Promise<void> {
  const p = getTransferPolicy();
  if (!p.enabled) return;

  const key = policyKey(args.asset, args.network);
  const decimals = decimalsForAsset(args.asset);
  const amtAtomic = tryParseAtomic(args.amount, decimals);
  if (amtAtomic === null || amtAtomic <= 0n) return;

  if (p.perTxCaps[key]) {
    const capAtomic = tryParseAtomic(p.perTxCaps[key], decimals);
    if (capAtomic !== null && amtAtomic > capAtomic) {
      throw new Error(
        `Transfer policy: per-tx cap exceeded for ${key} ` +
        `(need ${formatUnits(amtAtomic, decimals)}, cap ${p.perTxCaps[key]})`
      );
    }
  }

  if (p.perDayCaps[key]) {
    const capAtomic = tryParseAtomic(p.perDayCaps[key], decimals);
    if (capAtomic === null) return;
    const day = utcDayString();
    const spentAtomic = getSpentTodayUtcAtomic({
      asset: args.asset,
      network: args.network,
      dayUtc: day,
      decimals,
    });
    if (spentAtomic + amtAtomic > capAtomic) {
      throw new Error(
        `Transfer policy: daily cap exceeded for ${key} ` +
        `(need ${formatUnits(amtAtomic, decimals)}, cap ${p.perDayCaps[key]})`
      );
    }
  }
}

// ERC-20 Transfer event topic: keccak256("Transfer(address,address,uint256)")
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/**
 * Read the actual amount received by the VASP from a confirmed forward transaction.
 * Works for native tokens (ETH/MATIC/TRX) and ERC-20/TRC-20 tokens.
 * Returns the human-readable amount the recipient received, or null if unreadable.
 */
async function readActualForwardedAmount(
  txHash: string,
  network: string,
  rpcUrl: string,
  isNativeToken: boolean,
  tokenDecimals?: number,
): Promise<string | null> {
  try {
    if (network === 'TRON') {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (process.env.TRONGRID_API_KEY) headers['TRON-PRO-API-KEY'] = process.env.TRONGRID_API_KEY;

      if (isNativeToken) {
        // Native TRX: read amount from contract parameter
        const txRes = await fetch(`${rpcUrl}/wallet/gettransactionbyid`, {
          method: 'POST', headers, body: JSON.stringify({ value: txHash }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!txRes.ok) return null;
        const txInfo = await txRes.json() as {
          raw_data?: { contract?: Array<{ parameter?: { value?: { amount?: number } } }> };
        };
        const amountSun = txInfo.raw_data?.contract?.[0]?.parameter?.value?.amount;
        if (amountSun && amountSun > 0) return String(amountSun / 1_000_000);
        return null;
      } else {
        // TRC-20: read from transaction info logs
        const infoRes = await fetch(`${rpcUrl}/walletsolidity/gettransactioninfobyid`, {
          method: 'POST', headers, body: JSON.stringify({ value: txHash }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!infoRes.ok) return null;
        const info = await infoRes.json() as {
          log?: Array<{ topics: string[]; data: string }>;
        };
        if (info.log && info.log.length > 0) {
          for (const log of info.log) {
            if (log.topics && log.topics.length >= 3 && log.data) {
              const rawAmount = BigInt('0x' + log.data.replace(/^0x/, ''));
              const decimals = tokenDecimals ?? 6;
              return (Number(rawAmount) / Math.pow(10, decimals)).toFixed(decimals);
            }
          }
        }
        // Fallback: parse from raw contract data
        const txRes = await fetch(`${rpcUrl}/wallet/gettransactionbyid`, {
          method: 'POST', headers, body: JSON.stringify({ value: txHash }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!txRes.ok) return null;
        const txInfo = await txRes.json() as {
          raw_data?: { contract?: Array<{ parameter?: { value?: { data?: string } } }> };
        };
        const data = txInfo.raw_data?.contract?.[0]?.parameter?.value?.data;
        if (data && data.length >= 136) {
          const decimals = tokenDecimals ?? 6;
          const rawAmount = BigInt('0x' + data.slice(72, 136));
          return (Number(rawAmount) / Math.pow(10, decimals)).toFixed(decimals);
        }
        return null;
      }
    }

    // EVM (Ethereum / Polygon)
    const provider = new JsonRpcProvider(rpcUrl);
    if (isNativeToken) {
      // Native ETH/MATIC: tx.value is the amount received
      const tx = await provider.getTransaction(txHash);
      if (tx?.value !== null && tx?.value !== undefined) {
        return formatEther(tx.value);
      }
      return null;
    } else {
      // ERC-20: parse Transfer event from receipt logs
      const receipt = await provider.getTransactionReceipt(txHash);
      if (!receipt) return null;
      for (const log of receipt.logs) {
        if (log.topics[0] === ERC20_TRANSFER_TOPIC && log.topics.length >= 3) {
          const decimals = tokenDecimals ?? 6;
          const rawAmount = BigInt(log.data);
          return (Number(rawAmount) / Math.pow(10, decimals)).toFixed(decimals);
        }
      }
      return null;
    }
  } catch (err) {
    console.warn(`[Executor] Failed to read actual forwarded amount from chain:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// recoverGasDust() removed with Phase 2 of the Pillar 4 local-signing wipe.
// It was never called in enclave-only mode — gas-dust recovery after a
// TRC-20/ERC-20 forward is now the enclave's responsibility (see
// enclave_sweep_native_token in executor-bridge.ts for the EVM path; TRON
// sweep happens inside tron_tx::sign_transfer when is_gas_funding=true).
//
// The old local executeForward + executeRefund (~1240 lines) were already
// removed in an earlier cleanup pass. Only enclave-mode executors remain
// below (executeForwardEnclave, executeRefundEnclave).

// ─────────────────────────────────────────────────────────────
// Enclave mode: forward and refund using EnclaveSigner
// The agent fetches chain state from RPC, builds proposals,
// sends to enclave for signing, and broadcasts raw tx bytes.
// ─────────────────────────────────────────────────────────────

/**
 * Execute a forward task using enclave signing.
 * Same pipeline as executeForward but all signing goes through the enclave.
 */
async function executeForwardEnclave(
  task: AgentTask,
  signer: EnclaveSigner,
  _status: AgentStatus,
  apiClient: RiftApiClient,
  rpcUrl: string,
  signal?: AbortSignal,
  onProgress?: ProgressCallback,
): Promise<ExecutionLog> {
  const progress = (msg: string) => onProgress?.(logEntry(task, 'progress', msg));
  const state = getTaskState(task.id);
  const existing = state?.type === 'forward' ? state : null;

  if (task.derivationIndex === null || task.derivationIndex === undefined) {
    throw new Error('Forward task missing derivationIndex');
  }

  if (!task.amount) {
    throw new Error('Forward task missing amount');
  }

  if (task.settlementType && task.settlementType !== 'EXCHANGE' && task.settlementType !== 'FIAT') {
    throw new Error(
      `Forward task has settlementType=${task.settlementType}, expected EXCHANGE.`
    );
  }

  // Server contract: forward tasks always carry asset/network/depositAddress.
  // Assert here so TS narrows them to non-undefined for the rest of the
  // function — fiat-withdraw tasks (which lack these) are routed elsewhere
  // upstream in executeTask(). Capture into local consts so the narrowing
  // survives across the async closures below (where re-reading task.field
  // would lose the narrow).
  if (!task.asset || !task.network || !task.depositAddress || !task.invoiceId) {
    throw new Error('Forward task missing asset/network/depositAddress/invoiceId');
  }
  const taskAsset = task.asset;
  const taskNetwork = task.network;
  const taskDepositAddress = task.depositAddress;
  const taskInvoiceId = task.invoiceId;

  const isTron = taskNetwork === 'TRON';
  const enclaveNetwork = toEnclaveNetwork(taskNetwork);

  // 1. Derive address via enclave to verify it matches
  const { address: derivedAddress } = await signer.deriveAddress(
    task.derivationIndex,
    enclaveNetwork,
  );
  if (derivedAddress.toLowerCase() !== task.depositAddress.toLowerCase()) {
    throw new Error(
      `Address mismatch: enclave derived ${derivedAddress} but expected ${task.depositAddress}`
    );
  }

  upsertTaskState(task.id, {
    type: 'forward',
    vaspProviderId: (task.vaspProviderId || 'whitebit').toLowerCase(),
  });

  // 2. Create/reuse VASP deposit address (enclave HMAC for WhiteBIT signing)
  const exchangeClient = createExchangeClient(task.vaspProviderId, signer);
  if (!exchangeClient) {
    throw new Error(
      `Exchange not configured for provider "${(task.vaspProviderId || 'whitebit').toLowerCase()}".`
    );
  }

  // Server-forward-hash resume
  let forwardTxHashFromServer: string | undefined;
  if (!existing?.forwardTxHash && task.agentForwardTxHash) {
    forwardTxHashFromServer = task.agentForwardTxHash;
    upsertTaskState(task.id, { forwardTxHash: forwardTxHashFromServer });
  }

  let vaspDepositAddress = existing?.vaspDepositAddress;

  // Exchange config change detection
  const currentConfig = getExchangeConfig((task.vaspProviderId || 'whitebit').toLowerCase());
  const cachedBaseUrl = (existing as Record<string, unknown> | null)?.exchangeBaseUrl as string | undefined;
  const configChanged = currentConfig?.apiBaseUrl && cachedBaseUrl && currentConfig.apiBaseUrl !== cachedBaseUrl;
  if (vaspDepositAddress && configChanged && !existing?.forwardTxHash && !forwardTxHashFromServer) {
    vaspDepositAddress = undefined;
  }
  upsertTaskState(task.id, { exchangeBaseUrl: currentConfig?.apiBaseUrl });

  checkCancelled(signal);

  if (!vaspDepositAddress) {
    const depositResult = await exchangeClient.createDepositAddress(task.asset, task.network);
    vaspDepositAddress = depositResult.address;
    upsertTaskState(task.id, { vaspDepositAddress });
  }
  console.log(`[Executor/Enclave] VASP deposit address for ${task.invoiceId}: ${vaspDepositAddress}`);

  // Destination allowlist enforcement
  const policy = getTransferPolicy();
  if (policy.enabled && policy.enforceDestinationAllowlist) {
    const providerId = (task.vaspProviderId || 'whitebit').toLowerCase();
    if (providerId === 'coinmania') {
      const c = exchangeClient as unknown as { isAllowedDepositAddress?: (asset: string, network: string, address: string) => Promise<boolean> };
      const ok = await c.isAllowedDepositAddress?.(task.asset, task.network, vaspDepositAddress);
      if (!ok) throw new Error('Transfer policy: destination address is not in Coinmania address list');
    }
  }

  await apiClient.reportProgress(task.id, { vaspDepositAddress }).catch(() => {});

  const txHashes: Record<string, string> = {};
  let forwardTxHash: string | undefined = existing?.forwardTxHash ?? forwardTxHashFromServer;
  let sendAmountHuman: string | null = null;

  // Dedup broadcast retry: if enclave already signed but broadcast failed,
  // rebroadcast the stored raw_tx without re-signing.
  if (!forwardTxHash && existing?.signedRawTx) {
    const storedRawTx = existing.signedRawTx as string;
    console.log(`[Executor/Enclave] Rebroadcasting stored raw_tx for ${task.id}`);
    try {
      const broadcast = isTron
        ? await broadcastTronTx(storedRawTx, rpcUrl)
        : await broadcastEvmTx(storedRawTx, rpcUrl);
      forwardTxHash = broadcast.txHash;
      upsertTaskState(task.id, { forwardTxHash, forwardTxSentAt: new Date().toISOString() });
      progress('Rebroadcast stored transaction');
    } catch (e) {
      // Broadcast still failing — clear stored raw_tx so next attempt re-signs
      // (nonce may have been consumed by another tx)
      console.warn(`[Executor/Enclave] Rebroadcast failed: ${e instanceof Error ? e.message : e}`);
      upsertTaskState(task.id, { signedRawTx: undefined });
    }
  }

  if (!forwardTxHash) {
    checkCancelled(signal);

    // Snapshot exchange balance BEFORE forwarding
    if (!exchangeClient.getDepositStatus && exchangeClient.getAssetBalance) {
      try {
        const preBalance = await exchangeClient.getAssetBalance(task.asset, task.network);
        upsertTaskState(task.id, { preForwardBalance: preBalance });
      } catch { /* Non-fatal */ }
    }

    // Exchange min-deposit pre-check on the task amount — BEFORE any gas
    // funding or signing. The per-branch final amount can only deviate
    // from task.amount by dust or get capped to a lower balance, so the
    // token branches re-check with the exact amount below (cached, no
    // extra API call).
    await assertAboveExchangeMinDeposit(exchangeClient, taskAsset, taskNetwork, task.amount);

    if (isTron) {
      const tronAddr = derivedAddress;
      if (!task.tokenContract) {
        // Pillar 9: Native TRX forward — gas wallet funds bandwidth fee when needed.
        // Merchant receives exactly what was paid to the deposit address.
        const trxBalance = await getTrxBalance(tronAddr, rpcUrl);
        const fee = await estimateNativeTrxFee(tronAddr, vaspDepositAddress, trxBalance, rpcUrl);
        const bal = parseFloat(trxBalance);
        console.log(`[Executor/TRX] balance=${bal}, fee=${fee}, task.amount=${task.amount}`);

        // Fund from gas wallet when fee > 0 (Pillar 9: never deduct from payment)
        if (fee > 0) {
          const fundAmount = fee + 0.5; // buffer
          console.log(`[Executor/TRX] Funding bandwidth fee from gas wallet: ${fundAmount.toFixed(2)} TRX`);
          await withGasLock(task.network, async () => {
            const { address: gasAddr } = await signer.deriveAddress(0, 'tron', true);
            const gasBalance = await getTrxBalance(gasAddr, rpcUrl);
            console.log(`[Executor/TRX] Gas wallet ${gasAddr} balance: ${gasBalance} TRX`);
            if (parseFloat(gasBalance) < fundAmount) {
              throw new Error(`Gas wallet has insufficient TRX: ${gasBalance} (need ~${fundAmount.toFixed(2)})`);
            }
            const fundResult = await enclaveSendTrx(
              signer, 0, tronAddr, String(Math.ceil(fundAmount * 1e6) / 1e6),
              // Unique key per attempt so a failed broadcast doesn't burn a static
              // enclave dedup entry (`forward:gas-<invoiceId>`) and permanently block
              // retries. Matches the EVM gas path (`gas-funding-${Date.now()}`,
              // "not deduped"). Gas funding is destination-verified + bounded, so
              // re-signing is safe (any excess TRX is swept back to the gas wallet).
              'tron', `gas-${task.invoiceId}-${Date.now()}`, true, rpcUrl, true,
            ).catch((e: unknown) => {
              throw new Error(`Gas funding failed (gas wallet → deposit address): ${e instanceof Error ? e.message : String(e)}`);
            });
            console.log(`[Executor/TRX] Gas funded tx: ${fundResult.txHash} from ${gasAddr}`);
            progress('Bandwidth fee funded from gas wallet');
            const gasStatus = await waitForTronConfirmation(fundResult.txHash, rpcUrl, 60_000);
            if (gasStatus === 'reverted') throw new Error(`Gas funding tx reverted on-chain (${fundResult.txHash})`);
            console.log(`[Executor/TRX] Gas funding confirmed (${gasStatus})`);
          });
        }

        // Forward the received amount. For Pillar 9: gas wallet funds bandwidth fee,
        // so we forward task.amount (what the customer paid), NOT the full balance.
        // TRON cannot send the entire balance — bandwidth fee is deducted post-transfer.
        let forwardAmount: string;
        if (task.amount) {
          forwardAmount = task.amount;
        } else {
          // No specific amount — send balance minus bandwidth reserve
          const reserve = Math.max(fee, 0.3); // At least 0.3 TRX reserve for bandwidth
          forwardAmount = String(Math.floor((bal - reserve) * 1e6) / 1e6);
        }
        if (parseFloat(forwardAmount) <= 0) throw new Error(`TRX balance is zero at deposit address`);
        console.log(`[Executor/TRX] Forwarding: ${forwardAmount} TRX (balance=${bal}, fee=${fee}, task.amount=${task.amount})`);
        sendAmountHuman = forwardAmount;

        await enforceTransferPolicy({ type: 'forward', providerId: task.vaspProviderId ?? undefined, asset: task.asset, network: task.network, amount: forwardAmount, toAddress: vaspDepositAddress });

        const result = await enclaveSendTrx(
          signer, task.derivationIndex, vaspDepositAddress, forwardAmount,
          'tron', taskInvoiceId, true, rpcUrl,
        );
        forwardTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      } else {
        // TRC-20 forward
        const tronDecimals = 6;
        const tokenBalance = await getTrc20Balance(tronAddr, task.tokenContract, rpcUrl);
        let forwardAmount = tokenBalance;
        if (task.amount) {
          const taskAmtBig = tryParseAtomic(task.amount, tronDecimals);
          const balBig = tryParseAtomic(tokenBalance, tronDecimals);
          if (taskAmtBig !== null && taskAmtBig > 0n && balBig !== null) {
            const diff = balBig - taskAmtBig;
            const dustThreshold = 10n ** BigInt(tronDecimals) / 100n;
            if (diff >= 0n && diff < dustThreshold) {
              forwardAmount = tokenBalance;
            } else {
              forwardAmount = taskAmtBig < balBig ? task.amount : tokenBalance;
            }
          }
        }
        const fwdBig = tryParseAtomic(forwardAmount, tronDecimals);
        if (fwdBig === null || fwdBig <= 0n) forwardAmount = tokenBalance;
        sendAmountHuman = forwardAmount;

        // Nothing to forward — bail BEFORE funding TRX energy (mirrors the
        // ERC-20 guard; prevents gas-wallet drain + zero-amount proposals).
        const finalTronBig = tryParseAtomic(forwardAmount, tronDecimals);
        if (finalTronBig === null || finalTronBig <= 0n) {
          throw new Error('Zero balance at deposit address — nothing to forward');
        }

        // Re-check min deposit with the EXACT final amount (cached).
        await assertAboveExchangeMinDeposit(exchangeClient, taskAsset, taskNetwork, forwardAmount);

        await enforceTransferPolicy({ type: 'forward', providerId: task.vaspProviderId ?? undefined, asset: task.asset, network: task.network, amount: forwardAmount, toAddress: vaspDepositAddress });

        // Fund TRX energy if needed (using gas wallet via enclave), wrapped in gas lock
        await withGasLock(task.network, async () => {
        const estimatedTrx = await estimateEnergy(task.tokenContract!, tronAddr, vaspDepositAddress!, forwardAmount, rpcUrl);
        const trxBalance = await getTrxBalance(tronAddr, rpcUrl);
        if (parseFloat(trxBalance) < estimatedTrx) {
          const { address: gasAddr } = await signer.deriveAddress(0, 'tron', true);
          const gasBalance = await getTrxBalance(gasAddr, rpcUrl);
          // Fund only the SHORTFALL up to the (already-buffered) estimate — not the
          // full estimate on top of whatever TRX the deposit already holds. The
          // deposit ends at ~estimatedTrx; the small surplus sweeps back after.
          const fundAmount = Math.max(1, Math.ceil(estimatedTrx - parseFloat(trxBalance)));
          // Reserve ~1.5 TRX on top of fundAmount: sending TRX to an UNACTIVATED
          // deposit address (a fresh TRC-20 address holds no TRX) burns a ~1 TRX
          // account-creation fee from the gas wallet plus bandwidth. Checking only
          // `< fundAmount` lets a just-enough balance pass the pre-check and then
          // fail at broadcast with CONTRACT_VALIDATE_ERROR "balance is not sufficient".
          const requiredTrx = fundAmount + 1.5;
          if (parseFloat(gasBalance) < requiredTrx) {
            throw new Error(`Gas wallet has insufficient TRX: ${gasBalance} (need ~${requiredTrx} incl. account-creation fee)`);
          }
          // Fund gas via enclave (gas wallet → deposit address).
          // Unique key per attempt — see native-TRX gas note above. Prevents the
          // durable enclave dedup from blocking gas-funding retries after a failed
          // broadcast (e.g. insufficient balance).
          const gasResult = await enclaveSendTrx(
            signer, 0, tronAddr, String(fundAmount),
            'tron', `gas-${task.invoiceId}-${Date.now()}`, true, rpcUrl, true,
          ).catch((e: unknown) => {
            // Label the step so the failure is identifiable as GAS FUNDING (gas
            // wallet → deposit address), not the USDT transfer, in RIFT/dashboard.
            throw new Error(`Gas funding failed (gas wallet → deposit address): ${e instanceof Error ? e.message : String(e)}`);
          });
          console.log(`[Executor/Enclave/TRON] Funded TRX energy: ${gasResult.txHash}`);
          const gasStatus = await waitForTronConfirmation(gasResult.txHash, rpcUrl, 60_000);
          if (gasStatus === 'reverted') throw new Error(`Gas funding tx reverted on-chain (${gasResult.txHash})`);
        }
        }); // close withGasLock

        checkCancelled(signal);

        const estimatedTrx2 = await estimateEnergy(task.tokenContract!, tronAddr, vaspDepositAddress, forwardAmount, rpcUrl);
        const feeLimit = Math.ceil(estimatedTrx2 * 1e6); // Convert TRX to sun
        const result = await enclaveSendTrc20(
          signer, task.derivationIndex, task.tokenContract!, vaspDepositAddress,
          forwardAmount, 'tron', taskInvoiceId, true, rpcUrl, feeLimit,
        );
        forwardTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      }
    } else {
      // EVM forward
      const provider = new JsonRpcProvider(rpcUrl);

      if (task.isNativeToken) {
        // Pillar 9: Native token forward — gas wallet ALWAYS funds the gas cost.
        // Merchant receives exactly what was paid. No fee deduction from payment.
        const bal = await provider.getBalance(task.depositAddress);
        console.log(`[Executor/Native] Deposit ${task.depositAddress} balance: ${formatEther(bal)} (${bal} wei)`);
        if (bal <= 0n) throw new Error('Zero balance at deposit address');

        // Pillar 9: forward exactly task.amount — merchant gets what was invoiced
        let forwardAmountHuman: string;
        if (task.amount) {
          forwardAmountHuman = task.amount;
        } else {
          forwardAmountHuman = formatEther(bal);
        }
        console.log(`[Executor/Native] Forward amount: ${forwardAmountHuman}`);

        await enforceTransferPolicy({ type: 'forward', providerId: task.vaspProviderId ?? undefined, asset: task.asset, network: task.network, amount: forwardAmountHuman, toAddress: vaspDepositAddress });

        checkCancelled(signal);

        // ALWAYS fund gas from gas wallet (Pillar 9: never deduct from payment)
        const feeData = await provider.getFeeData();
        let gasLimit = 21000n;
        try {
          const estimated = await provider.estimateGas({ from: task.depositAddress, to: vaspDepositAddress, value: 1n });
          gasLimit = estimated > 21000n ? estimated + (estimated * 25n / 100n) : 21000n;
        } catch { /* fallback */ }
        const baseGasPrice = feeData.maxFeePerGas || feeData.gasPrice || 0n;
        const bufferedGasPrice = baseGasPrice * 2n; // 2x buffer for gas spike resilience
        const gasCost = gasLimit * bufferedGasPrice;
        console.log(`[Executor/Native] gasCost=${formatEther(gasCost)} — funding from gas wallet`);

        let gasFundResult: { txHash: string; fromAddress: string } | undefined;
        await withGasLock(taskNetwork, async () => {
          gasFundResult = await enclaveFundGas(signer, taskDepositAddress, formatEther(gasCost), enclaveNetwork, rpcUrl);
        });
        console.log(`[Executor/Native] Gas funded tx: ${gasFundResult?.txHash} from ${gasFundResult?.fromAddress}`);
        progress('Gas funded from gas wallet');

        if (gasFundResult?.txHash) {
          const receipt = await provider.waitForTransaction(gasFundResult.txHash, 1, 60_000);
          if (!receipt || receipt.status !== 1) {
            throw new Error(`Gas funding tx ${gasFundResult.txHash} failed or not confirmed`);
          }
          console.log(`[Executor/Native] Gas funding confirmed in block ${receipt.blockNumber}`);
        }

        // Re-check balance after funding to confirm
        const balAfter = await provider.getBalance(taskDepositAddress);
        console.log(`[Executor/Native] Balance after funding: ${formatEther(balAfter)} (${balAfter} wei)`);

        const result = await enclaveSendNativeToken(
          signer, task.derivationIndex, taskDepositAddress, vaspDepositAddress,
          forwardAmountHuman, enclaveNetwork, taskInvoiceId, true, rpcUrl,
        );
        forwardTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
        sendAmountHuman = forwardAmountHuman;

      } else if (task.tokenContract) {
        // ERC-20 forward
        const decimals = await getTokenDecimals(task.tokenContract, rpcUrl);
        const remainingBalance = await getErc20Balance(task.depositAddress, task.tokenContract, rpcUrl);
        let forwardAmount = remainingBalance;
        if (task.amount) {
          const taskBig = tryParseAtomic(task.amount, decimals);
          const balBig = tryParseAtomic(remainingBalance, decimals);
          if (taskBig !== null && taskBig > 0n && balBig !== null) {
            const diff = balBig - taskBig;
            const dustThreshold = 10n ** BigInt(decimals) / 100n;
            if (diff >= 0n && diff < dustThreshold) {
              forwardAmount = remainingBalance;
            } else {
              forwardAmount = taskBig < balBig ? task.amount : remainingBalance;
            }
          }
        }
        const fwdBig = tryParseAtomic(forwardAmount, decimals);
        if (fwdBig === null || fwdBig <= 0n) forwardAmount = remainingBalance;
        sendAmountHuman = forwardAmount;

        // Nothing to forward (address already swept / empty) — bail BEFORE
        // funding gas. Without this the retry loop funds gas from the gas
        // wallet and then the enclave rejects the zero-amount proposal
        // (INVALID_PROPOSAL "Amount must be positive") — wasted gas every
        // poll. Transient: retried next poll like the native-path guard.
        const finalBig = tryParseAtomic(forwardAmount, decimals);
        if (finalBig === null || finalBig <= 0n) {
          throw new Error('Zero balance at deposit address — nothing to forward');
        }

        // Re-check min deposit with the EXACT final amount (balance-capped
        // amounts can dip below the early task.amount check). Cached — no
        // extra API call.
        await assertAboveExchangeMinDeposit(exchangeClient, taskAsset, taskNetwork, forwardAmount);

        await enforceTransferPolicy({ type: 'forward', providerId: task.vaspProviderId ?? undefined, asset: task.asset, network: task.network, amount: forwardAmount, toAddress: vaspDepositAddress });

        // Fund gas for ERC-20 transfer via enclave gas wallet, wrapped in gas lock.
        // Use the locals captured at function entry (taskDepositAddress / taskNetwork)
        // so TS narrowing survives the async closure without `!` assertions.
        const depositAddr = taskDepositAddress;
        const networkName = taskNetwork;
        let erc20GasFundResult: { txHash: string } | undefined;
        await withGasLock(networkName, async () => {
          const gasNeeded = await checkGasNeededForErc20(depositAddr, task.tokenContract!, vaspDepositAddress!, forwardAmount, decimals, networkName, rpcUrl);
          if (gasNeeded > 0n) {
            erc20GasFundResult = await enclaveFundGas(signer, depositAddr, formatEther(gasNeeded), enclaveNetwork, rpcUrl);
            console.log(`[Executor/ERC20] Gas funded tx: ${erc20GasFundResult.txHash}`);
          }
        });

        // Wait for gas funding confirmation before ERC-20 transfer
        if (erc20GasFundResult?.txHash) {
          const receipt = await provider.waitForTransaction(erc20GasFundResult.txHash, 1, 60_000);
          if (!receipt || receipt.status !== 1) {
            throw new Error(`Gas funding tx ${erc20GasFundResult.txHash} failed or not confirmed`);
          }
          console.log(`[Executor/ERC20] Gas funding confirmed in block ${receipt.blockNumber}`);
          progress('Gas funded from gas wallet');
        }

        checkCancelled(signal);

        const result = await enclaveSendErc20Token(
          signer, task.derivationIndex, depositAddr, task.tokenContract!,
          vaspDepositAddress, forwardAmount, decimals, enclaveNetwork,
          taskInvoiceId, true, rpcUrl,
        );
        forwardTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      } else {
        throw new Error('Cannot determine token type for forward');
      }
    }

    upsertTaskState(task.id, {
      forwardTxHash,
      forwardTxSentAt: new Date().toISOString(),
      sendAmountHuman: sendAmountHuman || undefined,
    });
  }

  if (!sendAmountHuman && existing?.sendAmountHuman) {
    sendAmountHuman = existing.sendAmountHuman as string;
  }

  txHashes.forwardTxHash = forwardTxHash!;
  console.log(`[Executor/Enclave] Forward tx: ${forwardTxHash}`);
  progress(`Forwarded ${sendAmountHuman ?? task.amount} ${task.asset}`);

  // Wait for confirmation
  if (isTron) {
    const status = await waitForTronConfirmation(forwardTxHash!, rpcUrl, 120_000);
    if (status === 'reverted') {
      // The signed tx executed on-chain but REVERTED (e.g. wrong amount, or
      // insufficient energy) — it will NEVER succeed. Clear the persisted hash +
      // raw tx so the next attempt re-derives and re-sends a fresh forward,
      // instead of polling this dead hash forever ("Waiting for confirmation").
      // NOTE: the enclave's forward dedup may still block the re-sign until the
      // burned `forward:<invoiceId>` entry is cleared — surfaced as a clear error.
      console.error(`[Executor/Enclave] Forward tx REVERTED on-chain: ${forwardTxHash} — clearing for re-attempt`);
      upsertTaskState(task.id, { forwardTxHash: undefined, signedRawTx: undefined });
      throw new Error(`Forward tx reverted on-chain (${forwardTxHash!.slice(0, 16)}…) — cleared, will re-attempt`);
    }
    if (status !== 'confirmed') throw new Error('Forward tx not confirmed yet (will retry)');
    const tronDecimals = task.tokenContract ? 6 : 6;
    const actualAmount = await readActualForwardedAmount(forwardTxHash!, task.network, rpcUrl, !task.tokenContract, tronDecimals);
    if (actualAmount) { sendAmountHuman = actualAmount; upsertTaskState(task.id, { sendAmountHuman }); }
  } else {
    const provider = new JsonRpcProvider(rpcUrl);
    const evmReceipt = await provider.waitForTransaction(forwardTxHash!, 1, 120_000).catch(() => null);
    if (evmReceipt && evmReceipt.status === 0) throw new Error(`Forward tx reverted: ${forwardTxHash}`);
    if (!evmReceipt) throw new Error('Forward tx not confirmed yet (will retry)');
    const evmTokenDecimals = task.tokenContract ? await getTokenDecimals(task.tokenContract, rpcUrl) : 18;
    const actualAmount = await readActualForwardedAmount(forwardTxHash!, task.network, rpcUrl, !!task.isNativeToken, evmTokenDecimals);
    if (actualAmount) { sendAmountHuman = actualAmount; upsertTaskState(task.id, { sendAmountHuman }); }
  }

  // Report forwardTxHash for both EVM and TRON (dashboard progress + webhook correlation)
  await apiClient.reportProgress(task.id, { forwardTxHash: forwardTxHash! }).catch(() => {});

  upsertTaskState(task.id, { forwardTxConfirmedAt: new Date().toISOString(), forwardedAt: new Date().toISOString(), signedRawTx: undefined });
  progress(`Forward confirmed on ${task.network}`);

  // Gas dust recovery via enclave (best-effort)
  if (task.tokenContract) {
    const enclaveGasDustRecovery = async () => {
      try {
        const { address: gasAddr } = await signer.deriveAddress(0, enclaveNetwork, true);
        if (isTron) {
          const balance = await getTrxBalance(derivedAddress, rpcUrl);
          if (parseFloat(balance) <= 0.5) return;
          const fee = await estimateNativeTrxFee(derivedAddress, gasAddr, balance, rpcUrl);
          const sendable = parseFloat(balance) - fee;
          if (sendable <= 0) return;
          // isGasRecovery=true → enclave skips the allowlist after verifying the
          // destination is the seed-derived gas wallet (deposit → gas wallet sweep).
          await enclaveSendTrx(signer, task.derivationIndex!, gasAddr, String(Math.floor(sendable * 1e6) / 1e6), 'tron', `dust-${task.invoiceId}`, true, rpcUrl, false, undefined, true);
        } else {
          await enclaveSweepNativeToken(signer, task.derivationIndex!, derivedAddress, gasAddr, enclaveNetwork, `dust-${task.invoiceId}`, true, rpcUrl, undefined, true);
        }
      } catch { /* best-effort */ }
    };
    enclaveGasDustRecovery().catch(() => {});
  }

  // Record local ledger entry
  if (sendAmountHuman) {
    const decimals = decimalsForAsset(task.asset);
    const amountAtomic = tryParseAtomic(sendAmountHuman, decimals);
    addTransferLedgerEntry({
      id: randomUUID(), createdAt: new Date().toISOString(), dayUtc: utcDayString(),
      type: 'forward', providerId: task.vaspProviderId ?? undefined, asset: task.asset,
      network: task.network, amount: sendAmountHuman,
      amountAtomic: amountAtomic ? amountAtomic.toString() : undefined,
      decimals, toAddress: vaspDepositAddress, txHash: forwardTxHash!, status: 'confirmed',
    });
  }

  // 6. Approve conversion at VASP (skipped if conversion disabled for this provider)
  const providerId = (task.vaspProviderId || 'whitebit').toLowerCase();
  const conversionSkipped = !isConversionEnabled(providerId);
  let vaspConversionId: string | undefined = existing?.vaspConversionId;
  const vaspPayoutId: string | undefined = existing?.vaspPayoutId;
  let convertedAmount: string | undefined = existing?.convertedAmount;
  // Set when a conversion leg only partially filled — leftover source/USDT is
  // stranded in the merchant's spot account. Reported to RIFT so it raises a
  // REVIEW alert; the invoice still completes with the partial fiat that did
  // convert (which is what the bank withdraw will pay out).
  let conversionPartial = false;
  let conversionPartialNote: string | undefined;
  let convertedTargetAsset: string | undefined = vaspConversionId
    ? (task.targetAsset || task.fiatCurrency || 'USDT')
    : undefined;

  checkCancelled(signal);

  if (conversionSkipped) {
    console.log(`[Executor/Enclave] Auto-conversion disabled for provider "${providerId}" — skipping conversion step`);
  } else if (!vaspConversionId) {
    const retryAtMs = (existing as unknown as { conversionRetryAt?: string | null })?.conversionRetryAt
      ? Date.parse((existing as unknown as { conversionRetryAt: string }).conversionRetryAt)
      : NaN;
    if (Number.isFinite(retryAtMs) && Date.now() < retryAtMs) {
      const seconds = Math.ceil((retryAtMs - Date.now()) / 1000);
      throw new Error(`Conversion approval retry scheduled in ~${seconds}s`);
    }

    try {
      const targetAsset = task.targetAsset || task.fiatCurrency || 'USDT';
      convertedTargetAsset = targetAsset;

      // Pre-check: verify our specific deposit is credited at the exchange before conversion.
      let amountToConvert = sendAmountHuman || task.amount;
      if (exchangeClient.getDepositStatus && forwardTxHash) {
        try {
          const deposit = await exchangeClient.getDepositStatus(task.asset, forwardTxHash);
          if (!deposit) {
            throw new Error(`Deposit not yet visible at exchange for tx ${forwardTxHash.slice(0, 16)}... Waiting for detection.`);
          }
          // Permanent failure — deposit rejected or below minimum. Stop retrying.
          if (deposit.failed) {
            const reason = deposit.failReason || `Deposit failed at exchange (status ${deposit.rawStatus})`;
            console.error(`[Executor/Enclave] Deposit permanently failed: ${reason}`);
            throw new Error(`DEPOSIT_FAILED: ${reason}`);
          }
          // Compliance/Travel Rule hold — stop retrying, needs manual resolution.
          if (deposit.held) {
            const reason = deposit.holdReason || `Deposit held at exchange (status ${deposit.rawStatus})`;
            console.warn(`[Executor/Enclave] Deposit held: ${reason}`);
            throw new Error(`DEPOSIT_HELD: ${reason}`);
          }
          if (!deposit.credited) {
            const confInfo = deposit.confirmations
              ? ` (${deposit.confirmations.actual}/${deposit.confirmations.required} confirmations)`
              : '';
            throw new Error(`Deposit pending at exchange${confInfo}. Waiting for confirmations.`);
          }
          console.log(`[Executor/Enclave] Deposit credited at exchange: ${deposit.amount} ${task.asset}`);
          amountToConvert = deposit.amount;
        } catch (depositErr) {
          if (depositErr instanceof Error && (
            depositErr.message.includes('not yet visible') ||
            depositErr.message.includes('Deposit pending')
          )) throw depositErr;
          // Permanent deposit failures — propagate as conversion errors (will hit retry cap or fail immediately)
          if (depositErr instanceof Error && (
            depositErr.message.startsWith('DEPOSIT_FAILED:') ||
            depositErr.message.startsWith('DEPOSIT_HELD:')
          )) throw depositErr;
          // Pagination exhaustion — deposit not found after searching all records, needs manual check
          if (depositErr instanceof Error && depositErr.message.includes('check exchange manually')) {
            console.error(`[Executor/Enclave] Deposit search exhausted:`, depositErr.message);
            throw new Error(`DEPOSIT_FAILED: ${depositErr.message}`);
          }
          // Network/API errors — treat as transient, retry (don't silently skip and attempt conversion)
          console.warn(`[Executor/Enclave] Deposit status check failed (transient, will retry):`, depositErr instanceof Error ? depositErr.message : depositErr);
          throw new Error(`Deposit not yet visible at exchange for tx ${forwardTxHash.slice(0, 16)}... Waiting for detection.`);
        }
      }

      // For providers without tx-specific deposit tracking (e.g. Coinmania),
      // poll the asset balance to verify the deposit has been credited before conversion.
      if (!exchangeClient.getDepositStatus && exchangeClient.getAssetBalance) {
        const balance = await exchangeClient.getAssetBalance(task.asset, task.network);
        const balNum = Number(balance);
        const preForwardBalance = Number(existing?.preForwardBalance ?? '0');
        const expectedAmount = Number(amountToConvert);
        const actualIncrease = balNum - preForwardBalance;

        const minIncrease = expectedAmount * 0.95;
        const maxIncrease = expectedAmount * 1.10;

        if (actualIncrease < minIncrease) {
          const forwardedAt = existing?.forwardedAt;
          const waitMs = forwardedAt ? Date.now() - new Date(forwardedAt).getTime() : 0;
          const ATTRIBUTION_TIMEOUT_MS = 15 * 60 * 1000;

          if (waitMs > ATTRIBUTION_TIMEOUT_MS) {
            console.warn(`[Executor/Enclave] Deposit attribution timeout (${Math.round(waitMs / 60000)}min). ` +
              `Balance: ${balance}, pre-forward: ${preForwardBalance}, increase: ${actualIncrease.toFixed(6)}, ` +
              `expected: ~${amountToConvert}. Flagging for manual review.`);
            throw new Error(
              `Deposit attribution timeout after ${Math.round(waitMs / 60000)} minutes. ` +
              `Balance increase (${actualIncrease.toFixed(6)}) does not match expected (${amountToConvert}). ` +
              `Manual review required.`
            );
          }

          throw new Error(
            `Deposit not yet visible at exchange. Balance: ${balance}, pre-forward: ${preForwardBalance}, ` +
            `increase: ${actualIncrease.toFixed(6)}, expected: ~${amountToConvert}. Waiting for detection.`
          );
        }

        if (actualIncrease > maxIncrease) {
          console.warn(`[Executor/Enclave] Ambiguous deposit attribution: increase ${actualIncrease.toFixed(6)} ` +
            `exceeds expected ${expectedAmount} by >10%. Possible concurrent deposit. ` +
            `Converting only the expected amount to avoid misattribution.`);
        }

        const proof = {
          preForwardBalance: preForwardBalance.toFixed(6),
          currentBalance: balNum.toFixed(6),
          actualIncrease: actualIncrease.toFixed(6),
          expectedAmount: expectedAmount.toFixed(6),
          deltaPercent: ((actualIncrease / expectedAmount) * 100).toFixed(1),
          attributedAt: new Date().toISOString(),
        };
        upsertTaskState(task.id, { depositAttribution: proof });

        console.log(`[Executor/Enclave] Deposit attributed at exchange (delta: ${proof.deltaPercent}%, ` +
          `increase: ${proof.actualIncrease}, expected: ${proof.expectedAmount}, converting: ${amountToConvert} ${task.asset})`);
      }

      // Truncate to 8 decimals (WhiteBIT's max precision)
      // Use string-based parsing to avoid IEEE 754 floating point errors
      const truncDecimals = 8;
      const truncParts = amountToConvert.split('.');
      if (truncParts[1] && truncParts[1].length > truncDecimals) {
        amountToConvert = truncParts[0] + '.' + truncParts[1].slice(0, truncDecimals);
      }

      // Transfer from main account to trade (spot) account before conversion.
      const alreadyTransferred = existing?.mainToSpotTransferred;
      if (exchangeClient.transferToTradeAccount && !alreadyTransferred) {
        await exchangeClient.transferToTradeAccount(task.asset, amountToConvert);
        upsertTaskState(task.id, { mainToSpotTransferred: true } as unknown as Record<string, unknown>);
        await new Promise(resolve => setTimeout(resolve, 2000));
      }

      // Query actual spot balance — internal rounding can leave it fractionally less.
      let conversionAmount = amountToConvert;
      if (exchangeClient.getTradeBalance) {
        try {
          let spotBalance = '0';
          for (let attempt = 0; attempt < 3; attempt++) {
            spotBalance = await exchangeClient.getTradeBalance(task.asset);
            if (Number(spotBalance) > 0) break;
            if (attempt < 2) {
              console.log(`[Executor/Enclave] Spot balance is 0, retrying in 2s... (attempt ${attempt + 1}/3)`);
              await new Promise(resolve => setTimeout(resolve, 2000));
            }
          }
          const spotNum = Number(spotBalance);
          const requestedNum = Number(amountToConvert);
          if (spotNum > 0 && spotNum < requestedNum) {
            // Truncate spot balance to 8 decimals using string parsing (avoid FP errors)
            const sbParts = spotBalance.split('.');
            conversionAmount = sbParts[1] && sbParts[1].length > truncDecimals
              ? sbParts[0] + '.' + sbParts[1].slice(0, truncDecimals)
              : spotBalance;
            console.log(`[Executor/Enclave] Spot balance ${spotBalance} < requested ${amountToConvert}, converting ${conversionAmount}`);
          } else if (spotNum > 0 && spotNum >= requestedNum) {
            console.log(`[Executor/Enclave] Spot balance ${spotBalance} >= requested ${amountToConvert}, converting ${conversionAmount}`);
          } else {
            console.warn(`[Executor/Enclave] Spot balance still 0 after retries, using transfer amount ${amountToConvert}`);
          }
        } catch (balErr) {
          console.warn(`[Executor/Enclave] Trade balance check failed (non-fatal):`, balErr instanceof Error ? balErr.message : balErr);
        }
      }

      const hopState = existing ? {
        hop1OrderId: existing.hop1OrderId,
        hop1Market: existing.hop1Market,
        hop1Received: existing.hop1Received,
        hop2OrderId: existing.hop2OrderId,
        hop2Market: existing.hop2Market,
      } : undefined;
      const onHopProgress = (hopUpdate: { hop1OrderId?: string; hop1Market?: string; hop1Received?: string; hop2OrderId?: string; hop2Market?: string }) => {
        upsertTaskState(task.id, hopUpdate as unknown as Record<string, unknown>);
      };
      // Pass locked rates from invoice so limit orders use the promised rate, not current market.
      // After 3 failed conversion attempts (order timeout = market moved away from locked rate),
      // fall back to current market rate to avoid infinite retry loops.
      const conversionAttempts = (existing as Record<string, unknown> | null)?.conversionAttempts as number | undefined;
      const useLockedRates = (conversionAttempts ?? 0) < 3;
      const lockedRates = useLockedRates && (task.hop1Rate || task.hop2Rate)
        ? { hop1Rate: task.hop1Rate ?? undefined, hop2Rate: task.hop2Rate ?? undefined }
        : undefined;
      // Market-fallback slippage floor: when we've stopped using the locked
      // rate (it failed 3×), don't fill at ANY market price — refuse below
      // locked × (1 − tolerance). Protects against dumping the merchant's
      // funds far below the quote if the market genuinely moved. The order
      // still executes at the true market bid when above the floor.
      const SLIPPAGE_TOLERANCE = 0.03; // 3%
      const floorRates = !useLockedRates && (task.hop1Rate || task.hop2Rate)
        ? {
            hop1Rate: task.hop1Rate ? (parseFloat(task.hop1Rate) * (1 - SLIPPAGE_TOLERANCE)).toString() : undefined,
            hop2Rate: task.hop2Rate ? (parseFloat(task.hop2Rate) * (1 - SLIPPAGE_TOLERANCE)).toString() : undefined,
          }
        : undefined;
      if (!useLockedRates && (task.hop1Rate || task.hop2Rate)) {
        console.warn(`[Executor] Locked rate failed ${conversionAttempts} times — falling back to market rate (floor: locked − ${SLIPPAGE_TOLERANCE * 100}%) for ${task.id}`);
      }
      const conversionResult = await exchangeClient.approveConversion(
        task.asset,
        conversionAmount,
        targetAsset,
        task.network,
        hopState,
        onHopProgress,
        lockedRates,
        floorRates,
      );
      vaspConversionId = conversionResult.conversionId;
      convertedAmount = conversionResult.estimatedFiatAmount;
      if (conversionResult.partial) {
        conversionPartial = true;
        conversionPartialNote = conversionResult.partialNote;
        console.warn(
          `[Executor/Enclave] PARTIAL conversion for ${task.id}: ${conversionResult.partialNote ?? 'a leg did not fully fill'}. ` +
          `Reported fiat (${convertedAmount ?? '?'}) reflects only what filled; leftover remains at the exchange for manual handling.`,
        );
      }
      upsertTaskState(task.id, {
        vaspConversionId,
        convertedAmount: convertedAmount || undefined,
        conversionAttempts: 0,
        conversionRetryAt: null,
        conversionLastError: null,
        hop1OrderId: undefined,
        hop1Market: undefined,
        hop1Received: undefined,
        hop2OrderId: undefined,
        hop2Market: undefined,
      } as unknown as Record<string, unknown>);
      console.log(`[Executor/Enclave] VASP conversion approved: ${vaspConversionId}, received: ${convertedAmount ?? '?'} ${targetAsset}`);

      // Verify conversion actually completed
      if (exchangeClient.getConversionStatus) {
        try {
          const convStatus = await exchangeClient.getConversionStatus(vaspConversionId);
          console.log(`[Executor/Enclave] Conversion ${vaspConversionId} status: ${convStatus.status}`);
          if (convStatus.status === 'FAILED') {
            throw new Error(`Conversion ${vaspConversionId} confirmed but failed at exchange`);
          }
        } catch (statusErr) {
          if (statusErr instanceof Error && statusErr.message.includes('failed at exchange')) throw statusErr;
          console.warn(`[Executor/Enclave] Conversion status check failed (non-fatal):`, statusErr instanceof Error ? statusErr.message : statusErr);
        }
      }

      // Transfer converted asset from spot back to main account
      if (exchangeClient.transferFromTradeAccount && convertedAmount) {
        try {
          await exchangeClient.transferFromTradeAccount(targetAsset, convertedAmount);
          upsertTaskState(task.id, { spotToMainTransferred: true } as unknown as Record<string, unknown>);
        } catch (transferErr) {
          console.warn(`[Executor/Enclave] spot → main transfer failed (non-fatal):`, transferErr instanceof Error ? transferErr.message : transferErr);
        }
      }

      // Report conversion ID early so RIFT can correlate VASP webhooks
      await apiClient.reportProgress(task.id, { vaspConversionId }).catch((progressErr) => {
        console.warn(`[Executor/Enclave] Failed to report conversion progress:`, sanitizeForLog(progressErr));
      });
    } catch (err) {
      // Deposit-related waits: re-throw without incrementing retry counter
      if (err instanceof Error && (
        err.message.includes('not yet visible') ||
        err.message.includes('Deposit pending') ||
        err.message.includes('Waiting for detection') ||
        err.message.includes('Waiting for confirmations') ||
        err.message.includes('Not enough balance')
      )) {
        throw err;
      }

      // Preserve permanent error markers — fail task immediately, no retries
      if (err instanceof Error) {
        if (err.message.startsWith('COINMANIA_FORBIDDEN:') || err.message.startsWith('WHITEBIT_FORBIDDEN:')) {
          throw err;
        }
        // Deposit permanently failed (rejected, below minimum) or held (compliance) — no point retrying.
        // Re-throw directly; the outer permanent-error handler owns the single failTask() call.
        if (err.message.startsWith('DEPOSIT_FAILED:') || err.message.startsWith('DEPOSIT_HELD:')) {
          clearTaskState(task.id);
          throw err;
        }
      }

      const attempts = Number((existing as unknown as { conversionAttempts?: number })?.conversionAttempts ?? 0) + 1;
      const rawErr = err instanceof Error ? err.message : String(err);
      const userMsg = toUserFacingErrorMessage(rawErr, { network: task.network, asset: task.asset });

      // Report conversion retry state to server so dashboard can show progress
      await apiClient.reportProgress(task.id, {
        conversionError: userMsg,
        conversionRetries: attempts,
      }).catch(() => {});

      // If retry cap exceeded, report permanent failure
      if (attempts >= MAX_CONVERSION_RETRIES) {
        upsertTaskState(task.id, {
          conversionAttempts: attempts,
          conversionRetryAt: null,
          conversionLastError: rawErr,
        } as unknown as Record<string, unknown>);
        await apiClient.failTask(
          task.id,
          `Conversion exhausted after ${attempts} retries: ${userMsg}`,
          'CONVERSION_EXHAUSTED'
        ).catch(() => {});
        clearTaskState(task.id);
        throw new Error(
          `Conversion exhausted after ${attempts} retries: ${userMsg}`
        );
      }

      const backoffMs = conversionBackoffMs(attempts - 1);
      const retryAt = new Date(Date.now() + backoffMs).toISOString();
      upsertTaskState(task.id, {
        conversionAttempts: attempts,
        conversionRetryAt: retryAt,
        conversionLastError: rawErr,
      } as unknown as Record<string, unknown>);

      throw new Error(
        `Conversion approval failed (attempt ${attempts}/${MAX_CONVERSION_RETRIES}, will retry in ~${Math.ceil(backoffMs / 1000)}s): ` +
        `${userMsg}`
      );
    }
  }

  // 7. Report completion to RIFT server.
  // fiatAmountSettled = actual fiat received after the WhiteBIT order fill
  // (dealMoney - dealFee). RIFT stores this in Invoice.fiatAmountSettled,
  // which the auto-IBAN dispatch gate requires. Without it the bank withdraw
  // never queues. Only included when conversion happened.
  const completeData: ForwardCompleteData = {
    forwardTxHash: forwardTxHash!,
    vaspDepositAddress,
    vaspConversionId,
    vaspPayoutId,
    conversionDisabled: conversionSkipped || undefined,
    ...(vaspConversionId && convertedAmount ? { fiatAmountSettled: convertedAmount } : {}),
    ...(conversionPartial ? { conversionPartial: true, conversionPartialNote } : {}),
  };

  await apiClient.completeTask(task.id, completeData);
  clearTaskState(task.id);

  return {
    taskId: task.id, type: 'forward', status: 'success',
    message: conversionSkipped
      ? `Forwarded ${task.amount} ${task.asset} to exchange (conversion disabled)`
      : `Forwarded ${sendAmountHuman ?? task.amount} ${task.asset} and converted to ${convertedAmount ?? '?'} ${convertedTargetAsset ?? ''}`,
    txHashes, network: task.network, timestamp: new Date().toISOString(),
  };
}

/**
 * Execute a refund task using enclave signing.
 */
async function executeRefundEnclave(
  task: AgentTask,
  signer: EnclaveSigner,
  _status: AgentStatus,
  apiClient: RiftApiClient,
  rpcUrl: string,
  signal?: AbortSignal,
  onProgress?: ProgressCallback,
  totpCode?: string,
): Promise<ExecutionLog> {
  const progress = (msg: string) => onProgress?.(logEntry(task, 'progress', msg));
  const state = getTaskState(task.id);
  const existing = state?.type === 'refund' ? state : null;

  if (task.derivationIndex === null || task.derivationIndex === undefined) {
    throw new Error('Refund task missing derivationIndex');
  }
  if (!task.refundAmount || !task.toAddress) {
    throw new Error('Refund task missing refundAmount or toAddress');
  }
  // Server contract: refund tasks always carry asset/network/depositAddress/tokenContract.
  // Assert here so TS narrows them to non-undefined for the rest of the function
  // — fiat-withdraw tasks (which lack these) are routed elsewhere upstream.
  if (!task.asset || !task.network || !task.depositAddress) {
    throw new Error('Refund task missing asset/network/depositAddress');
  }
  const refundDepositAddress = task.depositAddress;
  const refundNetwork = task.network;

  const isTron = refundNetwork === 'TRON';
  const enclaveNetwork = toEnclaveNetwork(refundNetwork);

  // Verify address via enclave
  const { address: derivedAddress } = await signer.deriveAddress(task.derivationIndex, enclaveNetwork);
  if (derivedAddress.toLowerCase() !== task.depositAddress.toLowerCase()) {
    throw new Error(`Address mismatch: enclave derived ${derivedAddress} but expected ${task.depositAddress}`);
  }

  const txHashes: Record<string, string> = {};
  let refundTxHash: string | undefined = existing?.refundTxHash;
  let refundAmountHuman: string | null = null;

  // Build cosign data for refunds to non-allowlisted addresses (customer sender addresses)
  // ALL refund types need this — the enclave allowlist only has exchange deposit addresses
  const cosignData = (task.riftSignature && task.approvalId && task.paymentId && task.invoiceId)
    // cosignAmount = the EXACT human-decimal amount RIFT signed (task.refundAmount
    // is `refund.refundAmount.toString()`, identical to what the cosign approval
    // signed). The enclave verifies the cosign over THIS, not the on-chain
    // (atomic / swept) amount.
    ? { riftSignature: task.riftSignature, approvalId: task.approvalId, paymentId: task.paymentId, invoiceId: task.invoiceId, totpCode, cosignAmount: task.refundAmount ?? undefined }
    : undefined;

  // Without cosign, the enclave will reject refunds to non-allowlisted addresses.
  // Wait for the cosign approval to be created + approved before executing.
  if (!cosignData) {
    console.log(`[Executor] Refund ${task.id} has no cosign approval yet — skipping (reason: ${task.reason})`);
    return logEntry(task, 'waiting', 'Awaiting cosign approval for refund');
  }

  // Pillar 8: cosign-authorized refunds require a live enclave TOTP. The poller
  // never supplies one (it registers cosign refunds for merchant authorization
  // instead of executing them), so this only proceeds when called from the
  // DeFi Tracker /refunds/authorize endpoint with a merchant-entered code.
  if (!totpCode) {
    console.log(`[Executor] Refund ${task.id} awaiting merchant TOTP authorization (reason: ${task.reason})`);
    return logEntry(task, 'waiting', 'Awaiting your authorization in the DeFi Tracker');
  }

  // Dedup broadcast retry: if enclave already signed refund but broadcast failed
  if (!refundTxHash && existing?.signedRawTx) {
    const storedRawTx = existing.signedRawTx as string;
    console.log(`[Executor/Enclave] Rebroadcasting stored refund raw_tx for ${task.id}`);
    try {
      const broadcast = isTron
        ? await broadcastTronTx(storedRawTx, rpcUrl)
        : await broadcastEvmTx(storedRawTx, rpcUrl);
      refundTxHash = broadcast.txHash;
      upsertTaskState(task.id, { refundTxHash, refundTxSentAt: new Date().toISOString() });
      progress('Rebroadcast stored refund transaction');
    } catch (e) {
      console.warn(`[Executor/Enclave] Refund rebroadcast failed: ${e instanceof Error ? e.message : e}`);
      upsertTaskState(task.id, { signedRawTx: undefined });
    }
  }

  if (!refundTxHash) {
    if (isTron) {
      if (!task.tokenContract) {
        // Native TRX refund
        const trxBalance = await getTrxBalance(derivedAddress, rpcUrl);
        const fee = await estimateNativeTrxFee(derivedAddress, task.toAddress, trxBalance, rpcUrl);
        const refundAmt = task.refundAmount
          ? Math.min(parseFloat(task.refundAmount), parseFloat(trxBalance) - fee)
          : parseFloat(trxBalance) - fee;
        if (refundAmt <= 0) throw new Error(`TRX balance too low to cover fee`);
        const refundAmtRounded = Math.floor(refundAmt * 1e6) / 1e6;
        refundAmountHuman = String(refundAmtRounded);

        checkCancelled(signal);
        await enforceTransferPolicy({ type: 'refund', asset: task.asset, network: task.network, amount: String(refundAmtRounded), toAddress: task.toAddress });

        const result = await enclaveSendTrx(
          signer, task.derivationIndex, task.toAddress, String(refundAmtRounded),
          'tron', task.id, false, rpcUrl, false, cosignData,
        );
        refundTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      } else {
        // TRC-20 refund
        // Nothing to refund (address already swept / empty) — bail BEFORE
        // funding TRX energy. Mirrors the forward-path guard: prevents
        // gas-wallet drain + zero-amount enclave proposals on retries.
        const preBalance = await getTrc20Balance(derivedAddress, task.tokenContract, rpcUrl);
        const preBig = tryParseAtomic(preBalance, 6);
        if (preBig === null || preBig <= 0n) {
          throw new Error('Zero balance at deposit address — nothing to refund');
        }

        await withGasLock(task.network, async () => {
          const estimatedTrx = await estimateEnergy(task.tokenContract!, derivedAddress, task.toAddress!, task.refundAmount || '1', rpcUrl);
          const trxBalance = await getTrxBalance(derivedAddress, rpcUrl);
          if (parseFloat(trxBalance) < estimatedTrx) {
            const { address: gasAddr } = await signer.deriveAddress(0, 'tron', true);
            const gasBalance = await getTrxBalance(gasAddr, rpcUrl);
            // Fund only the shortfall up to the (buffered) estimate; surplus sweeps back.
            const fundAmount = Math.max(1, Math.ceil(estimatedTrx - parseFloat(trxBalance)));
            if (parseFloat(gasBalance) < fundAmount) throw new Error(`Gas wallet insufficient TRX: ${gasBalance}`);
            // Unique key per attempt (see forward gas note) so a failed broadcast
            // doesn't burn a static enclave dedup entry and block refund retries.
            const gasResult = await enclaveSendTrx(signer, 0, derivedAddress, String(fundAmount), 'tron', `gas-refund-${task.id}-${Date.now()}`, true, rpcUrl, true);
            const gasStatus = await waitForTronConfirmation(gasResult.txHash, rpcUrl, 60_000);
            if (gasStatus === 'reverted') throw new Error(`Refund gas funding tx reverted on-chain (${gasResult.txHash})`);
          }
        });
        checkCancelled(signal);

        const tokenBalance = await getTrc20Balance(derivedAddress, task.tokenContract, rpcUrl);
        refundAmountHuman = tokenBalance;

        checkCancelled(signal);
        await enforceTransferPolicy({ type: 'refund', asset: task.asset, network: task.network, amount: tokenBalance, toAddress: task.toAddress });

        const estimatedTrx2 = await estimateEnergy(task.tokenContract!, derivedAddress, task.toAddress, tokenBalance, rpcUrl);
        const feeLimit = Math.ceil(estimatedTrx2 * 1e6);
        const result = await enclaveSendTrc20(
          signer, task.derivationIndex, task.tokenContract, task.toAddress,
          tokenBalance, 'tron', task.id, false, rpcUrl, feeLimit, cosignData,
        );
        refundTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      }
    } else {
      // EVM refund
      if (!task.isNativeToken) {
        // Nothing to refund — bail BEFORE funding gas (mirrors the
        // forward-path guard; prevents wasted gas on swept addresses).
        const preDecimals = await getTokenDecimals(task.tokenContract!, rpcUrl);
        const preBalance = await getErc20Balance(task.depositAddress, task.tokenContract!, rpcUrl);
        const preBig = tryParseAtomic(preBalance, preDecimals);
        if (preBig === null || preBig <= 0n) {
          throw new Error('Zero balance at deposit address — nothing to refund');
        }

        // Fund gas for ERC-20 refund.
        // Use locals captured at function entry — TS narrowing survives
        // the async closure without `!` assertions.
        let refundGasFundResult: { txHash: string } | undefined;
        const refDepositAddr = refundDepositAddress;
        const refNetwork = refundNetwork;
        await withGasLock(refNetwork, async () => {
          const gasNeeded = await checkGasNeededForErc20(
            refDepositAddr, task.tokenContract!, task.toAddress!,
            task.refundAmount!, await getTokenDecimals(task.tokenContract!, rpcUrl),
            refNetwork, rpcUrl,
          );
          if (gasNeeded > 0n) {
            refundGasFundResult = await enclaveFundGas(signer, refDepositAddr, formatEther(gasNeeded), enclaveNetwork, rpcUrl);
          }
        });
        if (refundGasFundResult?.txHash) {
          const provider = new JsonRpcProvider(rpcUrl);
          const receipt = await provider.waitForTransaction(refundGasFundResult.txHash, 1, 60_000);
          if (!receipt || receipt.status !== 1) {
            throw new Error(`Gas funding tx ${refundGasFundResult.txHash} failed or not confirmed`);
          }
        }
        checkCancelled(signal);
      }

      if (task.isNativeToken) {
        // Native refund
        const provider = new JsonRpcProvider(rpcUrl);
        const bal = await provider.getBalance(task.depositAddress);
        const feeData = await provider.getFeeData();
        let gasLimit = 21000n;
        try {
          const estimated = await provider.estimateGas({ from: task.depositAddress, to: task.toAddress, value: 1n });
          gasLimit = estimated > 21000n ? estimated + (estimated * 25n / 100n) : 21000n;
        } catch {}
        const baseGasPrice = feeData.maxFeePerGas || feeData.gasPrice || 0n;
        const bufferedGasPrice = baseGasPrice * 2n; // 2x buffer for gas spike resilience
        const gasCost = gasLimit * bufferedGasPrice;
        if (bal <= gasCost) throw new Error('Insufficient balance for refund sweep');
        const maxSendable = bal - gasCost;

        let sendAmountWei = maxSendable;
        if (task.refundAmount) {
          try {
            const refundWei = parseUnits(task.refundAmount, 18);
            if (refundWei > 0n && refundWei < maxSendable) sendAmountWei = refundWei;
          } catch {}
        }
        const sendAmountEst = formatEther(sendAmountWei);
        refundAmountHuman = sendAmountEst;

        checkCancelled(signal);
        await enforceTransferPolicy({ type: 'refund', asset: task.asset, network: task.network, amount: sendAmountEst, toAddress: task.toAddress });

        if (sendAmountWei === maxSendable) {
          const result = await enclaveSweepNativeToken(
            signer, task.derivationIndex, task.depositAddress, task.toAddress,
            enclaveNetwork, task.id, false, rpcUrl, cosignData,
          );
          refundTxHash = result.txHash;
          if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
        } else {
          const result = await enclaveSendNativeToken(
            signer, task.derivationIndex, task.depositAddress, task.toAddress,
            task.refundAmount!, enclaveNetwork, task.id, false, rpcUrl, cosignData,
          );
          refundTxHash = result.txHash;
          if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
        }
      } else if (task.tokenContract) {
        // ERC-20 refund
        const decimals = await getTokenDecimals(task.tokenContract, rpcUrl);
        const remainingBalance = await getErc20Balance(task.depositAddress, task.tokenContract, rpcUrl);
        let refundAmount = remainingBalance;
        if (task.refundAmount) {
          const refundBig = tryParseAtomic(task.refundAmount, decimals);
          const balBig = tryParseAtomic(remainingBalance, decimals);
          if (refundBig !== null && refundBig > 0n && balBig !== null) {
            refundAmount = refundBig < balBig ? task.refundAmount : remainingBalance;
          }
        }
        refundAmountHuman = refundAmount;

        checkCancelled(signal);
        await enforceTransferPolicy({ type: 'refund', asset: task.asset, network: task.network, amount: refundAmount, toAddress: task.toAddress });

        const result = await enclaveSendErc20Token(
          signer, task.derivationIndex, task.depositAddress, task.tokenContract,
          task.toAddress, refundAmount, decimals, enclaveNetwork, task.id, false, rpcUrl, cosignData,
        );
        refundTxHash = result.txHash;
        if (result.rawTx) upsertTaskState(task.id, { signedRawTx: result.rawTx });
      } else {
        throw new Error('Cannot determine token type for refund');
      }
    }

    upsertTaskState(task.id, { type: 'refund', refundTxHash, refundTxSentAt: new Date().toISOString() });
  }

  if (!refundTxHash) throw new Error('Refund transaction not broadcast');
  txHashes.refundTxHash = refundTxHash;
  progress(`Refunding ${refundAmountHuman ?? task.refundAmount ?? ''} ${task.asset} to ${task.toAddress?.slice(0, 10)}...`);
  checkCancelled(signal);

  // Wait for confirmation
  if (isTron) {
    const status = await waitForTronConfirmation(refundTxHash, rpcUrl, 120_000);
    if (status === 'reverted') {
      // Reverted on-chain — never succeeds. Clear the persisted hash + raw tx so
      // a retry re-sends instead of polling the dead hash forever.
      console.error(`[Executor/Enclave] Refund tx REVERTED on-chain: ${refundTxHash} — clearing for re-attempt`);
      upsertTaskState(task.id, { refundTxHash: undefined, signedRawTx: undefined });
      throw new Error(`Refund tx reverted on-chain (${refundTxHash.slice(0, 16)}…) — cleared, will re-attempt`);
    }
    if (status !== 'confirmed') throw new Error('Refund tx not confirmed yet (will retry)');
  } else {
    const provider = new JsonRpcProvider(rpcUrl);
    const evmReceipt = await provider.waitForTransaction(refundTxHash, 1, 120_000).catch(() => null);
    if (evmReceipt && evmReceipt.status === 0) throw new Error(`Refund tx reverted: ${refundTxHash}`);
    if (!evmReceipt) throw new Error('Refund tx not confirmed yet (will retry)');
  }

  upsertTaskState(task.id, { refundTxConfirmedAt: new Date().toISOString(), signedRawTx: undefined });

  if (refundAmountHuman) {
    const decimals = decimalsForAsset(task.asset);
    const amountAtomic = tryParseAtomic(refundAmountHuman, decimals);
    addTransferLedgerEntry({
      id: randomUUID(), createdAt: new Date().toISOString(), dayUtc: utcDayString(),
      type: 'refund', asset: task.asset, network: task.network, amount: refundAmountHuman,
      amountAtomic: amountAtomic ? amountAtomic.toString() : undefined,
      decimals, toAddress: task.toAddress, txHash: refundTxHash, status: 'confirmed',
    });
  }

  await apiClient.completeTask(task.id, { refundTxHash });
  clearTaskState(task.id);

  return {
    taskId: task.id, type: 'refund', status: 'success',
    message: `Refunded ${task.refundAmount} ${task.asset} to ${task.toAddress.slice(0, 10)}...`,
    txHashes, network: task.network, timestamp: new Date().toISOString(),
  };
}

/**
 * Check if a deposit address needs gas for an ERC-20 transfer.
 * Returns the amount of gas needed in wei, or 0n if sufficient.
 */
async function checkGasNeededForErc20(
  fromAddress: string,
  tokenContract: string,
  toAddress: string,
  amount: string,
  decimals: number,
  network: string,
  rpcUrl: string,
): Promise<bigint> {
  const provider = new JsonRpcProvider(rpcUrl);
  const feeData = await provider.getFeeData();
  const maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  if (maxFeePerGas <= 0n) return 0n;

  let gasLimit = 100000n;
  try {
    const contract = new Contract(tokenContract, ['function transfer(address to, uint256 amount) returns (bool)'], provider);
    const amountWei = parseUnits(amount, decimals);
    gasLimit = await contract.transfer.estimateGas(toAddress, amountWei, { from: fromAddress });
    gasLimit = gasLimit + (gasLimit * 25n / 100n);
  } catch { /* fallback */ }

  // 100% buffer on fee (2x) to handle Polygon gas spikes between estimate and execution.
  // Previous 30% buffer caused repeated underfunding retries during gas volatility.
  const bufferedFee = maxFeePerGas * 2n;
  const requiredWei = gasLimit * bufferedFee;

  const currentWei = await provider.getBalance(fromAddress);
  if (currentWei >= requiredWei) return 0n;

  // Fund at least the full required amount — don't fund just the delta,
  // as gas may spike again before the transfer executes.
  return requiredWei - currentWei;
}

function logEntry(task: AgentTask, status: ExecutionLog['status'], message: string): ExecutionLog {
  return {
    taskId: task.id,
    type: task.type,
    status,
    message,
    timestamp: new Date().toISOString(),
  };
}

function logError(task: AgentTask, message: string): ExecutionLog {
  return logEntry(task, 'error', message);
}

/**
 * Detect expected transient states that represent progress, not failures.
 * These should show as "waiting" in the UI instead of "error".
 */
function isExpectedWaitingState(message: string): boolean {
  return message.includes('Deposit not yet visible at exchange')
    || message.includes('Deposit pending at exchange')
    || message.includes('Conversion approval retry scheduled')
    || (message.includes('Conversion approval failed') && (
      message.includes('Waiting for detection')
      || message.includes('Waiting for confirmations')
      || message.includes('Not enough balance')
    ))
    || message === 'Refund tx not confirmed yet (will retry)'
    || message.includes('not confirmed yet');
}

/**
 * Convert raw waiting-state messages into user-friendly progress text.
 */
function toWaitingMessage(raw: string): string {
  // "Deposit not yet visible at exchange for tx 0x6a5f..."
  const txMatch = raw.match(/for tx (0x[a-f0-9]{16})/i);
  const txShort = txMatch ? txMatch[1] + '...' : '';
  if (raw.includes('Deposit not yet visible')) {
    return `Waiting for exchange to detect deposit${txShort ? ` (${txShort})` : ''}`;
  }

  // "Deposit pending at exchange (66/100 confirmations). Waiting for confirmations."
  const confMatch = raw.match(/\((\d+)\/(\d+) confirmations\)/);
  if (raw.includes('Deposit pending') && confMatch) {
    return `Confirming deposit at exchange (${confMatch[1]}/${confMatch[2]})`;
  }
  if (raw.includes('Deposit pending')) {
    return 'Confirming deposit at exchange';
  }

  // "Conversion approval retry scheduled in ~31s"
  const retryMatch = raw.match(/retry scheduled in ~(\d+)s/);
  if (retryMatch) {
    return `Waiting to retry (${retryMatch[1]}s)`;
  }

  // "Conversion approval failed (attempt 3/20, will retry in ~120s): <reason>"
  const attemptMatch = raw.match(/attempt (\d+)\/\d+.*?:\s*(.+)/);
  if (attemptMatch) {
    // Recursively clean up the inner reason
    const innerReason = attemptMatch[2];
    if (innerReason.includes('Deposit not yet visible')) {
      return `Waiting for exchange to detect deposit${txShort ? ` (${txShort})` : ''}`;
    }
    const innerConf = innerReason.match(/\((\d+)\/(\d+) confirmations\)/);
    if (innerConf) {
      return `Confirming deposit at exchange (${innerConf[1]}/${innerConf[2]})`;
    }
    return innerReason;
  }

  // Refund tx not confirmed
  if (raw.includes('not confirmed yet')) {
    return 'Waiting for transaction confirmation';
  }

  return raw;
}

// ─── Auto-IBAN payout (M4) ─────────────────────────────────────────

// Per-uniqueId poll throttle for in-flight withdrawals.
//
// WhiteBIT's "checking / compliance review" stage (status 14) can sit for
// many minutes — sometimes longer for first-time IBAN dispatches. Hammering
// /history every 15s during that window is wasted load on both sides and
// fills the activity log with identical "Withdrawal in flight" rows.
//
// Once we've observed a DISPATCHED state, skip the next /history call until
// FIAT_WITHDRAW_INFLIGHT_THROTTLE_MS has elapsed. Submit-phase, NOT_FOUND
// (history record not yet visible), and terminal transitions are NOT
// throttled — only the boring "still pending" loop is.
const FIAT_WITHDRAW_INFLIGHT_THROTTLE_MS = 60_000;
const fiatWithdrawInflightLastPoll = new Map<string, number>();

// uniqueIds whose submit was 4xx-REJECTED by WhiteBIT this session.
//
// The enclave dedups fiat-withdraw signings on (invoice, beneficiary,
// amount) for 6h and returns the PRIOR uniqueId on a re-dispatch. That
// recovery path assumes the prior submit reached WhiteBIT — but if it was
// 4xx-rejected (e.g. 422 "Not enough money"), NO withdrawal record exists,
// and "recover via history poll" flips the invoice to DISPATCHED and polls
// forever for a record that will never appear. Remember rejections so the
// duplicate-recovery path reports FAILED instead. TTL matches the enclave
// dedup window.
const FIAT_WITHDRAW_REJECTED_TTL_MS = 6 * 3600_000;
const fiatWithdrawRejectedUniqueIds = new Map<string, number>();

// First time we saw NOT_FOUND for a uniqueId in the poll phase. If the
// history record hasn't appeared after this long, the submit almost
// certainly never created one (rejected / lost) — report terminal FAILED
// so the row exits DISPATCHED instead of polling forever. Normal records
// appear within seconds of the 201.
const FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS = 30 * 60_000;
const fiatWithdrawFirstNotFoundAt = new Map<string, number>();
// H1 safety net: a Coinmania withdrawal still "in flight" after this long is
// flagged for manual review (terminal status codes aren't mapped yet, so a
// revert can't be auto-detected). 6h — bank transfers settle well inside that.
const COINMANIA_WITHDRAW_STUCK_ALERT_MS = 6 * 60 * 60_000;

function pruneFiatWithdrawRejected(): void {
  const cutoff = Date.now() - FIAT_WITHDRAW_REJECTED_TTL_MS;
  for (const [id, at] of fiatWithdrawRejectedUniqueIds) {
    if (at < cutoff) fiatWithdrawRejectedUniqueIds.delete(id);
  }
}

/**
 * Execute a fiat-withdraw task. Two phases keyed by `task.action`:
 *
 *   'submit' — invoice is freshly converted (vaspStatus=COMPLETED) with a
 *     pinned beneficiary. Generate uniqueId, ask enclave to sign the
 *     WhiteBIT request, POST it. On 201 → DISPATCHED. On 4xx → FAILED.
 *
 *   'poll' — invoice already DISPATCHED with a uniqueId. Poll WhiteBIT
 *     /api/v4/main-account/history for that uniqueId. If a terminal
 *     status is observed (3/15=SETTLED, 4=REVERTED), report it. Otherwise
 *     return a "waiting" log so the poller doesn't escalate.
 *
 * The agent never touches the IBAN in either phase — that lives in the
 * enclave's sealed allowlist. Pillar 7 boundary preserved at this layer.
 */
async function executeFiatWithdraw(
  task: AgentTask,
  signer: EnclaveSigner,
  apiClient: RiftApiClient,
): Promise<ExecutionLog> {
  if (!task.invoiceId) {
    return logEntry(task, 'error', 'fiat-withdraw task missing invoiceId');
  }

  const exchangeClient = createExchangeClient(task.providerId, signer);
  if (!exchangeClient) {
    return logEntry(task, 'error', `Exchange client unavailable for provider '${task.providerId ?? 'whitebit'}'`);
  }
  // Route by provider. WhiteBIT is a single money-moving POST (handled below).
  // Coinmania is a two-step create→execute with guid persistence — delegated
  // to its own orchestrator, which keeps the WhiteBIT path untouched.
  if (exchangeClient instanceof CoinmaniaAgentClient) {
    // The signing gate lives INSIDE the orchestrator (audit B): the
    // already-executed re-report there needs no signing and must run first, so
    // a signing-off toggle can't false-FAIL a payout whose funds already moved.
    return executeCoinmaniaFiatWithdraw(task, signer, apiClient, exchangeClient);
  }
  if (!(exchangeClient instanceof WhiteBitAgentClient)) {
    return logEntry(task, 'error', `Provider '${task.providerId}' does not support fiat withdrawals`);
  }

  if (task.action === 'submit') {
    if (!task.beneficiaryId || !task.amount) {
      return logEntry(task, 'error', 'submit phase missing beneficiaryId/amount');
    }

    if (!task.invoiceId) {
      return logEntry(task, 'error', 'fiat-withdraw task missing invoiceId — RIFT must include it');
    }
    const invoiceId = task.invoiceId;

    // Generate uniqueId in the `rift-{invoiceId}-{nonce}` format
    // enforced enclave-side (H9). The enclave's dedup scan
    // (C2/C4) keys off (invoice_id, beneficiary_id, amount), so
    // even if the agent regenerates the nonce on retry, the
    // enclave catches duplicate signing and returns the prior
    // uniqueId for polling.
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const uniqueId = `rift-${invoiceId}-${nonce}`;

    let result: Awaited<ReturnType<WhiteBitAgentClient['submitFiatWithdraw']>>;
    try {
      result = await exchangeClient.submitFiatWithdraw({
        beneficiaryId: task.beneficiaryId,
        amount: task.amount,
        uniqueId,
        invoiceId,
      });
    } catch (err) {
      // Auth/network throw — usually transient. But certain enclave-side
      // refusals are PERMANENT (config disagrees with the requested
      // withdrawal): conversion disabled, beneficiary not allowlisted,
      // bank-transfer toggle off, rail unsupported. In those cases the
      // sweeper would just keep re-dispatching forever; report a clean
      // FAILED to RIFT so the merchant sees what's wrong.
      const msg = err instanceof Error ? err.message : String(err);
      // Mirrors enclave's full set of FIAT_WITHDRAW_* error codes (see
      // enclave/src/main.rs). Anything in this list is a structural
      // refusal that no retry can fix — report FAILED to RIFT
      // immediately so the row exits QUEUED instead of looping
      // forever. Errors NOT in this list (e.g. transport faults,
      // generic enclave errors) are treated as transient and the
      // sweeper TTL will re-dispatch.
      const PERMANENT_CODES = [
        // Configuration / state issues — merchant must fix on DeFi Tracker
        'FIAT_WITHDRAW_CONVERSION_DISABLED',
        'FIAT_WITHDRAW_DISABLED',
        'FIAT_WITHDRAW_NOT_ALLOWLISTED',
        'FIAT_WITHDRAW_UNKNOWN_RAIL',
        'FIAT_WITHDRAW_NO_API_CREDENTIALS',
        'FIAT_WITHDRAW_NO_EXCHANGE_CONFIG',
        'FIAT_WITHDRAW_MISSING_BENEFICIARY',
        // Amount / cap violations — merchant must adjust the invoice
        'FIAT_WITHDRAW_BAD_AMOUNT_FORMAT',
        'FIAT_WITHDRAW_BAD_AMOUNT',
        'FIAT_WITHDRAW_BELOW_MIN',
        'FIAT_WITHDRAW_ABOVE_MAX',
        'FIAT_WITHDRAW_PER_TX_CAP_EXCEEDED',
        'FIAT_WITHDRAW_DAILY_CAP_EXCEEDED',
        'FIAT_WITHDRAW_RAIL_DAILY_CAP_EXCEEDED',
        // Malformed agent input — never recovers without an agent fix
        'FIAT_WITHDRAW_NO_UNIQUE_ID',
        'FIAT_WITHDRAW_UNIQUE_ID_TOO_LONG',
        'FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT',
        'FIAT_WITHDRAW_UNIQUE_ID_BAD_CHARS',
        'FIAT_WITHDRAW_BAD_INVOICE_ID',
        'FIAT_WITHDRAW_BAD_ID',
        'FIAT_WITHDRAW_BAD_PROVIDER',
        // State corruption — sealed state needs operator intervention
        'FIAT_WITHDRAW_STATE_CORRUPT',
        'FIAT_WITHDRAW_CORRUPT_CAP',
        'FIAT_WITHDRAW_SERIALIZE_FAILED',
        'FIAT_WITHDRAW_HMAC_ERROR',
      ];
      const permanentCode = PERMANENT_CODES.find((code) => msg.includes(code));
      if (permanentCode) {
        console.warn(`[fiat-withdraw] permanent error for invoice ${invoiceId}: ${permanentCode} — reporting FAILED`);
        await apiClient.completeTask(task.id, {
          phase: 'submit',
          success: false,
          error: msg.slice(0, 500),
          errorCode: permanentCode,
          uniqueId,
        });
        return logEntry(task, 'error', `Fiat withdraw refused (${permanentCode}): ${msg.slice(0, 200)}`);
      }
      console.warn(`[fiat-withdraw] transient error for invoice ${invoiceId}: ${msg}`);
      return logEntry(task, 'error', msg);
    }

    if (result.ok === 'duplicate') {
      // Enclave detected this (invoice, beneficiary, amount) was
      // already signed within the dedup window.
      //
      // If we KNOW that prior submit was 4xx-rejected by WhiteBIT, there
      // is no history record to recover — flipping to DISPATCHED would
      // poll forever. Report FAILED with a clear reason instead. A retry
      // at the same amount stays blocked by the enclave dedup (by
      // design); a corrected amount (different cents) signs fresh.
      pruneFiatWithdrawRejected();
      let priorWasRejected = fiatWithdrawRejectedUniqueIds.has(result.priorUniqueId);
      if (!priorWasRejected) {
        // Persistent fallback — the in-memory map dies with the process,
        // but the enclave's 6h dedup does not. Task state remembers.
        try {
          priorWasRejected = !!getTaskState(task.id)?.rejectedUniqueIds?.includes(result.priorUniqueId);
        } catch { /* store locked — fall through to in-flight recovery */ }
      }
      if (priorWasRejected) {
        await apiClient.completeTask(task.id, {
          phase: 'submit',
          success: false,
          error: `Prior signing ${result.priorUniqueId} was rejected by WhiteBIT — no withdrawal record exists. Enclave dedup blocks a same-amount retry for up to 6h; a corrected amount signs fresh.`,
          errorCode: 'FIAT_WITHDRAW_PRIOR_REJECTED',
          uniqueId: result.priorUniqueId,
        });
        return logEntry(
          task,
          'error',
          `Fiat withdraw duplicate points at a REJECTED submit (uniqueId=${result.priorUniqueId}) — reported FAILED instead of polling for a record that never existed`,
        );
      }
      // Otherwise: agent crashed between the prior submit and the
      // /complete report. Use the prior uniqueId so RIFT transitions to
      // DISPATCHED with the right correlation key and the next poll cycle
      // finds the existing WhiteBIT record. No new POST to WhiteBIT.
      await apiClient.completeTask(task.id, {
        phase: 'submit',
        success: true,
        uniqueId: result.priorUniqueId,
      });
      return logEntry(
        task,
        'success',
        `Fiat withdraw recovered prior signing (uniqueId=${result.priorUniqueId}); poll will pick up history record`,
      );
    } else if (result.ok === true) {
      // Report DISPATCHED to RIFT. uniqueId is now the stable correlation
      // key; the poll phase next cycle will look it up in history.
      await apiClient.completeTask(task.id, {
        phase: 'submit',
        success: true,
        uniqueId,
        transactionId: result.transactionId,
      });
      return logEntry(
        task,
        'success',
        `Fiat withdraw queued (uniqueId=${uniqueId}${result.transactionId ? `, txnId=${result.transactionId}` : ''})`,
      );
    } else {
      // 4xx submit failure — terminal. Report FAILED so the dashboard
      // surfaces the WhiteBIT error message to the merchant.
      // Remember the rejection: the enclave HAS recorded this signing in
      // its 6h dedup log, so a re-dispatch at the same amount returns this
      // uniqueId as a "duplicate" — which must NOT be treated as a
      // recoverable in-flight withdrawal (no WhiteBIT record exists).
      // Exception: 409 means a record with this uniqueId DOES exist at
      // WhiteBIT — that one is genuinely recoverable via history poll.
      // Persisted in task state too (survives agent restarts, which wipe
      // the in-memory map while the enclave dedup keeps running).
      if (result.status !== 409) {
        fiatWithdrawRejectedUniqueIds.set(uniqueId, Date.now());
        try {
          const prior = getTaskState(task.id)?.rejectedUniqueIds ?? [];
          if (!prior.includes(uniqueId)) {
            upsertTaskState(task.id, { type: 'fiat-withdraw', rejectedUniqueIds: [...prior.slice(-9), uniqueId] });
          }
        } catch { /* store locked — in-memory map still covers this session */ }
      }
      await apiClient.completeTask(task.id, {
        phase: 'submit',
        success: false,
        error: result.errorBody.slice(0, 500),
        errorCode: result.code,
        uniqueId,
      });
      return logEntry(
        task,
        'error',
        `Fiat withdraw rejected (${result.status}): ${result.errorBody.slice(0, 200)}`,
      );
    }
  }

  if (task.action === 'poll') {
    if (!task.uniqueId) {
      return logEntry(task, 'error', 'poll phase missing uniqueId');
    }

    // Throttle: once we've seen DISPATCHED, skip /history for ~60s.
    // Use the SAME message format as the post-call "in flight" log so
    // mergeOrPrepend() (config/store.ts) dedupes throttle-skip ticks into
    // the same activity row, bumping repeatCount instead of stacking
    // duplicate entries.
    const lastPoll = fiatWithdrawInflightLastPoll.get(task.uniqueId);
    if (lastPoll && Date.now() - lastPoll < FIAT_WITHDRAW_INFLIGHT_THROTTLE_MS) {
      return logEntry(
        task,
        'waiting',
        `Withdrawal in flight — uniqueId=${task.uniqueId}`,
      );
    }

    let result: Awaited<ReturnType<WhiteBitAgentClient['pollFiatWithdrawStatus']>>;
    try {
      result = await exchangeClient.pollFiatWithdrawStatus(task.uniqueId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[fiat-withdraw] poll transient error for invoice ${task.invoiceId}: ${msg}`);
      return logEntry(task, 'error', msg);
    }

    if (result.state === 'NOT_FOUND') {
      // Withdrawal hasn't appeared in history yet — common for the first
      // few polls after submit. Don't throttle — we WANT fast detection of
      // the first history record so DISPATCHED lands promptly.
      //
      // Bounded: real records appear within seconds of the 201. If nothing
      // shows for FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS, the submit almost
      // certainly never created a record (e.g. a rejected submit whose
      // uniqueId was resurrected via the enclave dedup after an agent
      // restart wiped the in-memory rejection log). Report terminal FAILED
      // so the invoice exits DISPATCHED instead of polling forever.
      const firstSeen = fiatWithdrawFirstNotFoundAt.get(task.uniqueId) ?? Date.now();
      fiatWithdrawFirstNotFoundAt.set(task.uniqueId, firstSeen);
      if (Date.now() - firstSeen > FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS) {
        fiatWithdrawFirstNotFoundAt.delete(task.uniqueId);
        await apiClient.completeTask(task.id, {
          phase: 'poll',
          uniqueId: task.uniqueId,
          terminalStatus: 'FAILED',
          error: `No WhiteBIT history record for uniqueId=${task.uniqueId} after ${Math.round(FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS / 60_000)} min — the submit likely never created a withdrawal (rejected or lost). Retry the payout from the requisite page.`,
        });
        return logEntry(
          task,
          'error',
          `Fiat withdraw record never appeared for uniqueId=${task.uniqueId} — reported FAILED after ${Math.round(FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS / 60_000)} min of NOT_FOUND`,
        );
      }
      return logEntry(task, 'waiting', `Awaiting WhiteBIT history record for uniqueId=${task.uniqueId}`);
    }

    // Record exists — clear the NOT_FOUND timer for this uniqueId.
    fiatWithdrawFirstNotFoundAt.delete(task.uniqueId);

    if (result.state === 'DISPATCHED') {
      // Mark the throttle so the next ~60s of poll ticks skip /history.
      fiatWithdrawInflightLastPoll.set(task.uniqueId, Date.now());
      return logEntry(
        task,
        'waiting',
        `Withdrawal in flight (status ${result.rawStatus}) — uniqueId=${task.uniqueId}`,
      );
    }

    // Terminal state observed — report it and clear the throttle entry.
    fiatWithdrawInflightLastPoll.delete(task.uniqueId);
    await apiClient.completeTask(task.id, {
      phase: 'poll',
      uniqueId: task.uniqueId,
      terminalStatus: result.state, // 'SETTLED' | 'REVERTED'
      transactionId: result.record.transactionId,
      rawStatus: result.rawStatus,
    });
    return logEntry(
      task,
      'success',
      `Withdrawal ${result.state.toLowerCase()} (status ${result.rawStatus})`,
    );
  }

  return logEntry(task, 'error', `Unknown fiat-withdraw action '${task.action ?? '<missing>'}'`);
}

// Enclave FIAT_WITHDRAW_* refusals (+ Coinmania execute guards) that no
// retry can fix — report FAILED immediately rather than looping the sweeper.
// Mirrors executeFiatWithdraw's WhiteBIT PERMANENT_CODES set.
const COINMANIA_WITHDRAW_PERMANENT_CODES = [
  'FIAT_WITHDRAW_CONVERSION_DISABLED', 'FIAT_WITHDRAW_DISABLED', 'FIAT_WITHDRAW_NOT_ALLOWLISTED',
  'FIAT_WITHDRAW_UNKNOWN_RAIL', 'FIAT_WITHDRAW_NO_API_CREDENTIALS', 'FIAT_WITHDRAW_NO_EXCHANGE_CONFIG',
  'FIAT_WITHDRAW_MISSING_BENEFICIARY', 'FIAT_WITHDRAW_NAME_TOO_LONG', 'FIAT_WITHDRAW_PROVIDER_RAIL_MISMATCH',
  'FIAT_WITHDRAW_BANK_NOT_SUPPORTED',
  'FIAT_WITHDRAW_BAD_AMOUNT_FORMAT', 'FIAT_WITHDRAW_BAD_AMOUNT', 'FIAT_WITHDRAW_BELOW_MIN', 'FIAT_WITHDRAW_ABOVE_MAX',
  'FIAT_WITHDRAW_PER_TX_CAP_EXCEEDED', 'FIAT_WITHDRAW_DAILY_CAP_EXCEEDED', 'FIAT_WITHDRAW_RAIL_DAILY_CAP_EXCEEDED',
  'FIAT_WITHDRAW_NO_UNIQUE_ID', 'FIAT_WITHDRAW_UNIQUE_ID_TOO_LONG', 'FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT',
  'FIAT_WITHDRAW_UNIQUE_ID_BAD_CHARS', 'FIAT_WITHDRAW_BAD_INVOICE_ID', 'FIAT_WITHDRAW_BAD_ID', 'FIAT_WITHDRAW_BAD_PROVIDER',
  'FIAT_WITHDRAW_STATE_CORRUPT', 'FIAT_WITHDRAW_CORRUPT_CAP', 'FIAT_WITHDRAW_SERIALIZE_FAILED', 'FIAT_WITHDRAW_HMAC_ERROR',
  'COINMANIA_EXECUTE_BAD_PROVIDER', 'COINMANIA_EXECUTE_BAD_GUID',
];

/**
 * Coinmania fiat-withdraw orchestrator. Two-step create→execute (vs
 * WhiteBIT's single POST). The request guid is persisted the instant create
 * returns — BEFORE execute — so a crash resumes at execute rather than
 * re-creating (the enclave 6h dedup would refuse a re-create, stranding the
 * withdrawal). RIFT is told uniqueId = GUID, so the guid is the RIFT-side
 * correlation key and the server state machine + poll stay provider-agnostic.
 */
async function executeCoinmaniaFiatWithdraw(
  task: AgentTask,
  signer: EnclaveSigner,
  apiClient: RiftApiClient,
  client: CoinmaniaAgentClient,
): Promise<ExecutionLog> {
  const invoiceId = task.invoiceId;
  if (!invoiceId) return logEntry(task, 'error', 'fiat-withdraw task missing invoiceId');

  if (task.action === 'submit') {
    if (!task.beneficiaryId || !task.amount) {
      return logEntry(task, 'error', 'submit phase missing beneficiaryId/amount');
    }
    const beneficiaryId = task.beneficiaryId;
    const amount = task.amount;

    // Resume from persisted state if a guid was already created for this task.
    // The state READ is wrapped in try/catch (a locked store must not crash
    // the task); the re-report is deliberately kept OUTSIDE that try — see C2.
    let guid: string | undefined;
    let riftUniqueId: string | undefined;
    let alreadyExecuted = false;
    try {
      const st = getTaskState(task.id);
      guid = st?.coinmaniaWithdrawGuid;
      riftUniqueId = st?.coinmaniaWithdrawUniqueId;
      alreadyExecuted = !!(guid && st?.coinmaniaWithdrawExecuted);
    } catch {
      /* store locked — proceed without resume */
    }
    // Executed but the DISPATCHED report never reached RIFT (crash between
    // execute and report) → just re-report; do NOT execute again. This MUST
    // stay out of the try above: if it were inside, a transient completeTask
    // failure would be swallowed and control would fall through and
    // RE-EXECUTE an already-settled withdrawal (audit C2). Here a throw
    // propagates → the task simply retries the re-report next cycle.
    if (alreadyExecuted && guid) {
      await apiClient.completeTask(task.id, { phase: 'submit', success: true, uniqueId: guid, transactionId: guid });
      return logEntry(task, 'success', `Coinmania withdraw recovered executed guid=${guid} — reported DISPATCHED`);
    }

    // Signing gate (audit F10) — placed AFTER the already-executed re-report
    // (which needs no signing) so a signing-off toggle can't false-FAIL a
    // payout whose funds already moved (audit B). Everything below is
    // enclave-signed (create/execute) or signed via the client hook (poll);
    // refuse cleanly and report FAILED so the requisite leaves QUEUED instead
    // of churning through the sweeper every cycle.
    if (!getExchangeConfig('coinmania')?.signingEnabled) {
      await apiClient.completeTask(task.id, {
        phase: 'submit', success: false,
        error: 'Coinmania bank withdrawal requires request signing to be enabled — the enclave signs create/execute and the status poll. Enable request signing on the Coinmania provider.',
        errorCode: 'COINMANIA_WITHDRAW_SIGNING_DISABLED',
      });
      return logEntry(task, 'error', 'Coinmania withdraw refused — request signing is disabled');
    }

    // ── CREATE (unless resuming with a persisted guid) ──
    if (!guid) {
      const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      riftUniqueId = `rift-${invoiceId}-${nonce}`;
      let created: Awaited<ReturnType<CoinmaniaAgentClient['createFiatWithdraw']>>;
      try {
        created = await client.createFiatWithdraw({ beneficiaryId, amount, uniqueId: riftUniqueId, invoiceId }, signer);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const permanentCode = COINMANIA_WITHDRAW_PERMANENT_CODES.find((c) => msg.includes(c));
        if (permanentCode) {
          await apiClient.completeTask(task.id, { phase: 'submit', success: false, error: msg.slice(0, 500), errorCode: permanentCode, uniqueId: riftUniqueId });
          return logEntry(task, 'error', `Coinmania withdraw refused (${permanentCode}): ${msg.slice(0, 200)}`);
        }
        return logEntry(task, 'error', `Coinmania withdraw create transient: ${msg.slice(0, 200)}`);
      }

      if (created.ok === 'duplicate') {
        // Enclave signed a prior create but no guid was persisted (crash
        // between create-POST and persist). The created request (if any) is
        // un-executed — no money moved. Report FAILED; the enclave dedup
        // blocks a same-amount re-create for 6h, a corrected amount signs
        // fresh, and ops can cancel the orphan in Coinmania.
        await apiClient.completeTask(task.id, {
          phase: 'submit', success: false,
          // Honest message (audit H2): a same-amount retry — including from the
          // requisite page — stays blocked by the enclave 6h dedup, so DON'T
          // imply "just retry". The converted funds are safe in the Coinmania
          // account; the operator can complete the payout manually there, or
          // retry automatically after the dedup window clears.
          error: `Coinmania: a prior create for this payout was signed but its request id was lost before execution, so it was NOT completed and no funds moved. Your converted funds are safe in your Coinmania account. A same-amount auto-retry is blocked for up to 6h — complete the payout manually in Coinmania, or retry later.`,
          errorCode: 'FIAT_WITHDRAW_DUPLICATE_NO_GUID', uniqueId: created.priorUniqueId,
        });
        return logEntry(task, 'error', 'Coinmania withdraw duplicate without a persisted guid — reported FAILED (no funds moved)');
      }
      if (created.ok === false) {
        await apiClient.completeTask(task.id, {
          phase: 'submit', success: false, error: created.errorBody.slice(0, 500),
          errorCode: created.statusCode != null ? `CM_${created.statusCode}` : undefined, uniqueId: riftUniqueId,
        });
        return logEntry(task, 'error', `Coinmania withdraw create rejected (${created.status}): ${created.errorBody.slice(0, 200)}`);
      }
      guid = created.requestGuid;
      // PERSIST GUID IMMEDIATELY — before execute — for crash recovery. If we
      // CANNOT persist it, we must NOT execute (audit C1): a crash after a
      // successful execute would leave funds moved with no recoverable guid —
      // RIFT would re-dispatch, re-create, hit the enclave 6h dedup, and
      // report FAILED while the money actually left, inviting a manual
      // double-pay. Aborting before any money moves keeps it safe: the created
      // request is left un-executed (harmless) and the task retries.
      try {
        upsertTaskState(task.id, { type: 'coinmania-fiat-withdraw', coinmaniaWithdrawGuid: guid, coinmaniaWithdrawUniqueId: riftUniqueId });
      } catch (persistErr) {
        const pm = persistErr instanceof Error ? persistErr.message : String(persistErr);
        console.error(`[coinmania-withdraw] could not persist request guid ${guid} (${pm}) — NOT executing, to avoid an unrecoverable money-moved-but-FAILED state; will retry`);
        return logEntry(task, 'error', 'Coinmania withdraw: could not persist request guid before execute — aborted to stay safe; will retry');
      }
    }

    // ── EXECUTE ──
    let exec: Awaited<ReturnType<CoinmaniaAgentClient['executeFiatWithdraw']>>;
    try {
      exec = await client.executeFiatWithdraw(guid, signer);
    } catch (err) {
      // Transient execute error — guid is persisted, so the next dispatch
      // resumes at execute (idempotent: statusCode 12 = already executed).
      const msg = err instanceof Error ? err.message : String(err);
      const permanentCode = COINMANIA_WITHDRAW_PERMANENT_CODES.find((c) => msg.includes(c));
      if (permanentCode) {
        await apiClient.completeTask(task.id, { phase: 'submit', success: false, error: msg.slice(0, 500), errorCode: permanentCode, uniqueId: guid });
        return logEntry(task, 'error', `Coinmania withdraw execute refused (${permanentCode}): ${msg.slice(0, 200)}`);
      }
      return logEntry(task, 'error', `Coinmania withdraw execute transient: ${msg.slice(0, 200)}`);
    }

    if (exec.ok === 'mfa_required') {
      // Coinmania demands an interactive OTP the agent can't provide. The
      // withdrawal was CREATED but not dispatched — no funds moved. Surface
      // for manual completion; do not retry (would loop on MFA forever).
      await apiClient.completeTask(task.id, {
        phase: 'submit', success: false,
        error: `Coinmania requires MFA to execute this withdrawal (created guid=${guid}). The agent cannot complete MFA headless — complete it in the Coinmania app, or disable per-withdrawal MFA on the API key so payouts run automatically.`,
        errorCode: 'COINMANIA_WITHDRAW_MFA_REQUIRED', uniqueId: guid,
      });
      return logEntry(task, 'error', `Coinmania withdraw needs MFA (guid=${guid}) — reported FAILED for manual completion`);
    }
    if (exec.ok === false) {
      await apiClient.completeTask(task.id, {
        phase: 'submit', success: false, error: exec.errorBody.slice(0, 500),
        errorCode: exec.statusCode != null ? `CM_${exec.statusCode}` : undefined, uniqueId: guid,
      });
      return logEntry(task, 'error', `Coinmania withdraw execute rejected (${exec.status}): ${exec.errorBody.slice(0, 200)}`);
    }
    // Accepted — mark executed and report DISPATCHED (uniqueId = guid).
    try {
      upsertTaskState(task.id, { type: 'coinmania-fiat-withdraw', coinmaniaWithdrawExecuted: true });
    } catch {
      /* best-effort — the RIFT DISPATCHED report is the source of truth */
    }
    await apiClient.completeTask(task.id, { phase: 'submit', success: true, uniqueId: guid, transactionId: guid });
    return logEntry(task, 'success', `Coinmania withdraw executed (status ${exec.status}) guid=${guid}`);
  }

  if (task.action === 'poll') {
    // For Coinmania, RIFT carries the request guid in the uniqueId slot.
    const guid = task.uniqueId;
    if (!guid) return logEntry(task, 'error', 'poll phase missing correlation guid');

    // The status poll is signed via the client hook — can't poll unsigned.
    // Don't terminate (the payout may be in flight); surface it so the merchant
    // re-enables signing to resume tracking (audit F10/B).
    if (!getExchangeConfig('coinmania')?.signingEnabled) {
      return logEntry(task, 'error', 'Coinmania withdrawal status poll needs request signing enabled — re-enable it to resume tracking this payout.');
    }

    const lastPoll = fiatWithdrawInflightLastPoll.get(guid);
    if (lastPoll && Date.now() - lastPoll < FIAT_WITHDRAW_INFLIGHT_THROTTLE_MS) {
      return logEntry(task, 'waiting', `Withdrawal in flight — guid=${guid}`);
    }

    let result: Awaited<ReturnType<CoinmaniaAgentClient['pollFiatWithdrawStatus']>>;
    try {
      result = await client.pollFiatWithdrawStatus(guid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[coinmania-withdraw] poll transient error for invoice ${invoiceId}: ${msg}`);
      return logEntry(task, 'error', msg);
    }

    if (result.state === 'NOT_FOUND') {
      const firstSeen = fiatWithdrawFirstNotFoundAt.get(guid) ?? Date.now();
      fiatWithdrawFirstNotFoundAt.set(guid, firstSeen);
      if (Date.now() - firstSeen > FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS) {
        fiatWithdrawFirstNotFoundAt.delete(guid);
        await apiClient.completeTask(task.id, {
          phase: 'poll', uniqueId: guid, terminalStatus: 'FAILED',
          error: `No Coinmania withdrawal record for guid=${guid} after ${Math.round(FIAT_WITHDRAW_NOT_FOUND_TIMEOUT_MS / 60_000)} min — retry the payout from the requisite page.`,
        });
        return logEntry(task, 'error', `Coinmania withdraw record never appeared for guid=${guid} — reported FAILED`);
      }
      return logEntry(task, 'waiting', `Awaiting Coinmania withdrawal record for guid=${guid}`);
    }

    fiatWithdrawFirstNotFoundAt.delete(guid);
    if (result.state === 'DISPATCHED') {
      fiatWithdrawInflightLastPoll.set(guid, Date.now());
      // H1 safety net: terminal Coinmania status codes are not yet mapped, so
      // a REVERTED withdrawal also reads as DISPATCHED. If it stays "in flight"
      // far longer than a bank transfer should, escalate so the merchant
      // checks their Coinmania account manually (the funds may have bounced).
      // First-DISPATCHED time is persisted so the timer survives restarts.
      try {
        const st = getTaskState(task.id);
        let firstAt = st?.coinmaniaWithdrawFirstDispatchAt;
        if (!firstAt) {
          firstAt = new Date().toISOString();
          upsertTaskState(task.id, { type: 'coinmania-fiat-withdraw', coinmaniaWithdrawFirstDispatchAt: firstAt });
        }
        const elapsed = Date.now() - Date.parse(firstAt);
        if (Number.isFinite(elapsed) && elapsed > COINMANIA_WITHDRAW_STUCK_ALERT_MS) {
          return logEntry(
            task,
            'error',
            `Coinmania withdrawal has been in flight for ${Math.round(elapsed / 3_600_000)}h (status ${result.rawStatus}) — this is unusually long. Check the payout in your Coinmania account; if it was returned, the funds are back in your Coinmania balance. guid=${guid}`,
          );
        }
      } catch {
        /* store locked — skip the durable stuck-check this cycle */
      }
      return logEntry(task, 'waiting', `Withdrawal in flight (status ${result.rawStatus}) — guid=${guid}`);
    }
    fiatWithdrawInflightLastPoll.delete(guid);
    await apiClient.completeTask(task.id, {
      phase: 'poll', uniqueId: guid, terminalStatus: result.state, transactionId: guid, rawStatus: result.rawStatus,
    });
    return logEntry(task, 'success', `Withdrawal ${result.state.toLowerCase()} (status ${result.rawStatus})`);
  }

  return logEntry(task, 'error', `Unknown fiat-withdraw action '${task.action ?? '<missing>'}'`);
}
