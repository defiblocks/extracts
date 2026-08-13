/**
 * RIFT API client for the Wallet Agent.
 * Communicates with the server using Bearer token authentication.
 */
import { readFileSync } from 'fs';
import { join, dirname } from 'path';

// Resolve the tracker version once at load and send it to RIFT as
// X-Agent-Version on every authenticated call. RIFT uses this to block
// requisite creation when the tracker is out of date (version-skew guard).
// Same multi-path resolution as server.ts (bundled cwd/__dirname + dev paths).
function resolveAgentVersion(): string | null {
  const candidates = [
    join(process.cwd(), 'package.json'),
    join(__dirname, 'package.json'),
    join(dirname(__dirname), 'package.json'),
    join(dirname(dirname(__dirname)), 'package.json'),
  ];
  for (const p of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(p, 'utf-8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch { /* try next candidate */ }
  }
  return null;
}
const AGENT_VERSION = resolveAgentVersion();

export interface AgentTask {
  id: string;
  type: 'forward' | 'refund' | 'fiat-withdraw';
  // Most fields are forward/refund specific. fiat-withdraw uses a sparse
  // subset (see "Fiat-withdraw-specific" below). Keeping the union flat
  // (vs. discriminated) preserves backward compatibility with the existing
  // poller's task-grouping logic which keys off `network:depositAddress`.
  // For fiat-withdraw, both fields are intentionally agent-side defaults.
  paymentId?: string;
  invoiceId?: string;
  depositAddress?: string;
  derivationIndex?: number | null;
  asset?: string;
  network?: string;
  isNativeToken?: boolean;
  tokenContract?: string | null;
  createdAt: string;
  // Forward-specific — agent creates VASP deposit address and approves conversion
  amount?: string;
  paymentIds?: string[];      // All ACCEPTED payment IDs included in this forward
  settlementType?: string;    // 'EXCHANGE' (current), 'FIAT' (legacy) — agent runs VASP for both
  fiatCurrency?: string;      // Pricing currency (e.g. 'GEL') — what merchant prices invoices in
  targetAsset?: string;       // Actual conversion target on exchange (e.g. 'USDT') — computed server-side
  vaspProviderId?: string;    // Which VASP to use — provider name (e.g. 'whitebit')
  agentForwardTxHash?: string | null; // Server-known forward tx hash (for resume after dismiss/reopen)
  // Locked rates from invoice creation — agent uses these for limit orders
  exchangeRate?: string | null;
  hop1Rate?: string | null;      // Locked asset→USDT rate (two-hop)
  hop2Rate?: string | null;      // Locked USDT→fiat rate (two-hop)
  // Refund-specific
  refundId?: string;
  refundAmount?: string;
  kytFee?: string;
  originalAmount?: string;
  toAddress?: string;
  reason?: string;
  // KYT cosign authorization (for kyt_flagged refunds)
  riftSignature?: string | null;
  approvalId?: string | null;
  // Fiat-withdraw-specific (M4)
  action?: 'submit' | 'poll'; // Two phases of the withdraw lifecycle
  providerId?: string;
  beneficiaryId?: string;
  rail?: string;
  uniqueId?: string;          // Set on 'poll' tasks; agent generates on 'submit'
}

export interface AgentStatus {
  merchant: {
    id: string;
    businessName: string;
    settlementType: string;
    settlementCurrency: string;
    kytFeeModel: string;
  };
  rift: {
    kytFeeUsdc: number;
    kytFeeEth: number;
  };
  pendingTasks: {
    forwards: number;
    refunds: number;
    total: number;
  };
  rpc?: Record<string, string>;
  addressPool?: Record<string, { available: number; total: number }>;
  // On-demand admin log fetch — present only when an admin has queued one (the
  // server claims it once, on the internal presence poll). The agent reads its
  // own log file for the window and submits via submitLogs().
  pendingLogFetch?: PendingLogFetch;
}

export interface PendingLogFetch {
  requestId: string;
  since: string;   // "N hours ago" or "YYYY-MM-DD HH:MM:SS"
  until: string;   // e.g. "now"
  grep: string | null;
}

export interface TasksResponse {
  tasks: AgentTask[];
  forwardCount: number;
  refundCount: number;
  blocked?: boolean;
  blockedReason?: string;
}

export interface ForwardCompleteData {
  forwardTxHash: string;
  vaspDepositAddress?: string;
  vaspConversionId?: string;
  vaspPayoutId?: string;
  commissionTxHash?: string;
  conversionDisabled?: boolean;
  /**
   * True when a conversion leg only partially filled — leftover source/USDT
   * is stranded in the merchant's spot account. The invoice still completes
   * with the partial fiat that converted; RIFT raises a REVIEW alert so the
   * merchant handles the leftover manually.
   */
  conversionPartial?: boolean;
  conversionPartialNote?: string;
  /**
   * Net fiat received post-conversion (e.g. WhiteBIT dealMoney − dealFee).
   * Decimal-as-string so the server can store full precision. Sent only
   * when conversion actually happened (vaspConversionId set). RIFT stores
   * this in `Invoice.fiatAmountSettled`, which the auto-IBAN dispatch gate
   * keys on — without it the bank withdraw never queues.
   */
  fiatAmountSettled?: string;
}

export interface RefundCompleteData {
  refundTxHash: string;
}

/**
 * Auto-IBAN payout (M4) — discriminated union for the two phases of the
 * fiat-withdraw lifecycle. Matches the schema enforced by RIFT's
 * /api/agent/tasks/[taskId]/complete handler.
 */
export type FiatWithdrawCompleteData =
  | {
      phase: 'submit';
      success: true;
      uniqueId: string;
      transactionId?: string;
    }
  | {
      phase: 'submit';
      success: false;
      error: string;
      errorCode?: string;
      uniqueId?: string;
    }
  | {
      phase: 'poll';
      uniqueId: string;
      terminalStatus: 'SETTLED' | 'REVERTED' | 'FAILED';
      transactionId?: string;
      rawStatus?: number;
      error?: string;
    };

export interface ExchangeQuotePublish {
  providerName: string;
  cryptoAsset: 'ETH' | 'MATIC' | 'USDC' | 'USDT' | 'TRX';
  network: 'ETHEREUM' | 'POLYGON' | 'TRON';
  fiatCurrency: 'USD' | 'EUR' | 'GEL';
  targetAsset: string;
  bid: number;
  ask: number;
  rawPrice?: number;
  expiresAt: string; // ISO string
}

export class RiftApiClient {
  private baseUrl: string;
  private apiKey: string;
  private instanceId: string | null;

  constructor(baseUrl: string, apiKey: string, instanceId?: string | null) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.instanceId = instanceId ?? null;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    opts?: { internal?: boolean; claimLogs?: boolean },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (this.instanceId) {
      headers['X-Agent-Instance-Id'] = this.instanceId;
    }
    if (AGENT_VERSION) {
      headers['X-Agent-Version'] = AGENT_VERSION;
    }
    if (opts?.internal) {
      headers['X-Agent-Source'] = 'internal';
    }
    // Only the presence poller sets this. The server claims a pending admin
    // log-fetch (atomic get+delete) ONLY for this caller, so the task poller —
    // which also polls /status with internal=true but ignores pendingLogFetch —
    // can never steal-and-drop the request.
    if (opts?.claimLogs) {
      headers['X-Log-Claim'] = '1';
    }

    const response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({ error: response.statusText })) as Record<string, unknown>;
      throw new Error(
        `API error ${response.status}: ${errorBody.error || response.statusText}`
      );
    }

    return response.json() as Promise<T>;
  }

  /**
   * Fetch pending tasks (forwards and refunds).
   */
  async getTasks(): Promise<TasksResponse> {
    return this.request<TasksResponse>('GET', '/api/agent/tasks', undefined, { internal: true });
  }

  /**
   * Set a beneficiary as the default for its rail. Metadata-only — no
   * cosign, no enclave call (per the auto-IBAN plan: switching default
   * only steers among already-cosign-allowlisted destinations).
   */
  async setBeneficiaryDefault(beneficiaryId: string): Promise<{ success: boolean; alreadyDefault?: boolean }> {
    return this.request<{ success: boolean; alreadyDefault?: boolean }>(
      'POST',
      `/api/agent/beneficiaries/${beneficiaryId}/default`,
      {},
    );
  }

  /**
   * Per-id default-for-rail flags from the RIFT mirror. The enclave
   * doesn't track defaults (sealed state stays minimal), so this is
   * the only way to know which beneficiary is "default for its rail".
   */
  async getBeneficiaryDefaults(): Promise<{ defaults: Record<string, boolean> }> {
    return this.request<{ defaults: Record<string, boolean> }>(
      'GET',
      '/api/agent/beneficiaries/defaults',
    );
  }

  /**
   * Best-effort cleanup of the RIFT-side MerchantBeneficiary mirror
   * after a direct (non-cosign) removal in the enclave. Canonical
   * state is the enclave's sealed allowlist; this just keeps the
   * dashboard view in sync.
   */
  async removeBeneficiaryMirror(beneficiaryId: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'DELETE',
      `/api/agent/beneficiaries/${beneficiaryId}`,
    );
  }

  /**
   * Mirror the per-provider bank-transfer toggle to RIFT after a direct
   * (non-cosign) flip in the enclave. RIFT's Merchant.bankTransferEnabled
   * map drives the invoice form's IBAN picker + withdraw-fee gross-up;
   * canonical state is the enclave's sealed flag.
   */
  async setBankTransferMirror(provider: string, enabled: boolean): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      '/api/agent/bank-transfer-mirror',
      { provider, enabled },
    );
  }

  /**
   * Report task completion with transaction hashes and VASP data.
   */
  async completeTask(
    taskId: string,
    data: ForwardCompleteData | RefundCompleteData | FiatWithdrawCompleteData
  ): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      `/api/agent/tasks/${taskId}/complete`,
      data as unknown as Record<string, unknown>
    );
  }

  /**
   * Report partial progress (VASP identifiers) before task completion.
   * Enables webhook correlation for events arriving before task is fully done.
   */
  async reportProgress(
    taskId: string,
    data: { vaspDepositAddress?: string; vaspConversionId?: string; vaspPayoutId?: string; forwardTxHash?: string; conversionError?: string; conversionRetries?: number }
  ): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      `/api/agent/tasks/${taskId}/progress`,
      data as unknown as Record<string, unknown>
    );
  }

  /**
   * Submit the result of an on-demand admin log fetch (claimed via the presence
   * poll's pendingLogFetch). Body is gzipped journal text, base64-encoded.
   */
  async submitLogs(data: {
    requestId: string;
    gzipB64: string;
    lines: number;
    bytes: number;
    truncated: boolean;
    source: string;
    error?: string | null;
  }): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      '/api/agent/logs',
      data as unknown as Record<string, unknown>,
    );
  }

  /**
   * Report task failure with optional structured provider error details.
   */
  async failTask(
    taskId: string,
    error: string,
    code?: string,
    providerError?: { provider?: string; httpStatus?: number; body?: string; endpoint?: string }
  ): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      `/api/agent/tasks/${taskId}/fail`,
      { error, code, ...(providerError ? { providerError } : {}) }
    );
  }

  /**
   * Reopen a dismissed/failed task so it reappears in the next poll.
   */
  async reopenTask(taskId: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      `/api/agent/tasks/${taskId}/reopen`,
      {}
    );
  }

  /**
   * Fetch agent status and configuration.
   */
  async getStatus(opts?: { internal?: boolean; claimLogs?: boolean }): Promise<AgentStatus> {
    return this.request<AgentStatus>('GET', '/api/agent/status', undefined, opts);
  }

  /**
   * Register the wallet's xpub with the RIFT server.
   * This ensures the server derives matching deposit addresses.
   */
  async getRegistrationChallenge(network: string): Promise<{ nonce: string }> {
    return this.request<{ nonce: string }>(
      'GET',
      `/api/agent/register-wallet/challenge?network=${encodeURIComponent(network)}`
    );
  }

  async registerWallet(
    xpub: string,
    network?: 'ETHEREUM' | 'POLYGON' | 'TRON',
    attestation?: {
      bindingSignature: string;
      attestationDocument: string;
      nonce: string;
    },
  ): Promise<{ success: boolean; firstAddress: string }> {
    return this.request<{ success: boolean; firstAddress: string }>(
      'POST',
      '/api/agent/register-wallet',
      {
        xpub,
        ...(network ? { network } : {}),
        ...(attestation ? {
          binding_signature: attestation.bindingSignature,
          attestation_document: attestation.attestationDocument,
          nonce: attestation.nonce,
        } : {}),
      }
    );
  }

  /**
   * Reset the wallet's xpub registration on the server.
   */
  async resetWallet(network?: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      '/api/agent/reset-wallet',
      { ...(network ? { network } : {}) }
    );
  }

  /**
   * Report VASP capabilities to RIFT server.
   * Called on startup so the web UI can show VASP configuration status.
   * Supports both legacy (single provider) and new (multi-provider) payloads.
   */
  async reportVaspCapabilities(capabilities: {
    // Multi-provider (new)
    providers?: Array<{ providerId: string; conversionEnabled: boolean }>;
    // Legacy (first provider — server still reads these)
    vaspProviderId?: string;
    hasApiKey?: boolean;
    hasApiSecret?: boolean;
    payoutProfileId?: string | null;
    lastHealthCheck?: { success: boolean; timestamp: string } | null;
    // Enclave state (for reprovision token binding)
    enclaveConfigVersion?: number;
  }): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      '/api/agent/status',
      capabilities as Record<string, unknown>,
      { internal: true },
    );
  }

  /**
   * Publish exchange quotes (used for providers that require authenticated rate access).
   */
  async publishQuotes(quotes: ExchangeQuotePublish[]): Promise<{ success: boolean; count: number }> {
    return this.request<{ success: boolean; count: number }>(
      'POST',
      '/api/agent/quotes',
      { quotes } as unknown as Record<string, unknown>
    );
  }

  /**
   * Get address pool status from the server.
   */
  async getAddressPool(): Promise<Record<string, { available: number; total: number }>> {
    return this.request<Record<string, { available: number; total: number }>>(
      'GET',
      '/api/agent/addresses',
      undefined,
      { internal: true },
    );
  }

  /**
   * Push pre-generated deposit addresses to the server.
   */
  async pushAddresses(network: string, addresses: Array<{ address: string; derivationIndex: number }>): Promise<{
    accepted: number;
    rejected: number;
    duplicates: number;
    poolSize: number;
  }> {
    return this.request<{ accepted: number; rejected: number; duplicates: number; poolSize: number }>(
      'POST',
      '/api/agent/addresses',
      { network, addresses } as unknown as Record<string, unknown>,
      { internal: true },
    );
  }

  /**
   * Fetch co-sign configuration from RIFT server.
   */
  async getCosignConfig(): Promise<{ enabled: boolean; publicKey: string | null }> {
    return this.request<{ enabled: boolean; publicKey: string | null }>(
      'GET',
      '/api/agent/cosign'
    );
  }

  /**
   * Request a co-signature from RIFT server for an enclave config change.
   * Creates a PENDING approval — merchant must approve in dashboard.
   */
  async requestCosign(params: {
    action: string;
    params: unknown;
    configVersion: number;
  }): Promise<{ approvalId: string; status: string; message: string }> {
    return this.request<{ approvalId: string; status: string; message: string }>(
      'POST',
      '/api/agent/cosign',
      params as unknown as Record<string, unknown>
    );
  }

  /**
   * Poll for approved co-sign approvals (unacked).
   */
  async pollCosignApprovals(): Promise<{
    approvals: Array<{
      id: string;
      action: string;
      params: Record<string, unknown>;
      configVersion: number;
      status: string;
      signature?: string;
      message?: string;
      approvedAt?: string;
    }>;
  }> {
    return this.request('GET', '/api/agent/cosign/approvals?status=approved');
  }

  /**
   * Acknowledge receipt of an approved co-sign (idempotent).
   */
  async ackCosignApproval(id: string, dismiss = false): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      'POST',
      `/api/agent/cosign/approvals/${id}/ack`,
      dismiss ? { dismiss: true } : {}
    );
  }

  /**
   * Test connectivity and authentication.
   */
  async testConnection(): Promise<boolean> {
    try {
      await this.getStatus();
      return true;
    } catch {
      return false;
    }
  }

  // RIFT TOTP provisioning + verification removed — Pillar 8: enclave is sole TOTP authority
  // RIFT TOTP reset approval flow removed — email-OTP is the only RIFT recovery path

  /**
   * Emergency cosign-pubkey rotation: ask RIFT to sign a rotation-intent
   * message with the NEW cosign privkey. The enclave verifies the signature
   * against the new_pubkey. Gated by merchant password + RIFT TOTP on RIFT side.
   */
  async requestCosignRotationIntent(params: {
    newPubkey: string;
    requestId: string;
    password: string;
    totpCode: string;
  }): Promise<{ newPubkey: string; requestId: string; signature: string }> {
    return this.request(
      'POST',
      '/api/agent/cosign/rotation-intent',
      params,
    );
  }
}
