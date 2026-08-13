// ─── Auth token management ───────────────────────────────────────────────────
// The agent issues HMAC-signed session tokens with a 30-min TTL.
// Stored in sessionStorage — closing the tab clears the token.
// The web UI obtains it via POST /auth (password + 2FA → token) or from
// POST /setup-seed (returns token on initial setup).

let authToken: string | null = sessionStorage.getItem('enclave_auth_token');

export function setAuthToken(token: string) {
  authToken = token;
  sessionStorage.setItem('enclave_auth_token', token);
}

export function getAuthToken(): string | null {
  return authToken;
}

export function clearAuthToken() {
  authToken = null;
  sessionStorage.removeItem('enclave_auth_token');
}

// ─── Core request helper ─────────────────────────────────────────────────────

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401) {
    clearAuthToken();
    throw new ApiError('Unauthorized', 401);
  }

  // Sliding session: server sends a refreshed token when session is past halfway.
  // Silently update — user stays logged in as long as they're active.
  const refreshedToken = res.headers.get('X-Refreshed-Token');
  if (refreshedToken) {
    setAuthToken(refreshedToken);
  }

  const json = await res.json();
  if (!res.ok) {
    throw new ApiError(json.error || json.message || 'Request failed', res.status, json);
  }
  return json as T;
}

export class ApiError extends Error {
  status: number;
  data?: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface HealthResponse {
  ok: boolean;
}

export interface StatusResponse {
  setupComplete: boolean;
  unlocked: boolean;
  agentRunning: boolean;
  enclaveMode: boolean;
  enclaveConnected: boolean;
  twoFactorEnabled: boolean;
  twoFactorEnforceable?: boolean;
  /** TOTP exists in enclave but user never acknowledged the QR. */
  totpSetupPending?: boolean;
  /** True when RIFT's cosign pubkey differs from the one pinned in the enclave
   *  (e.g. after a RIFT password reset regenerated the keypair). UI uses this
   *  to show the "Re-pair Co-signer" panel only when rotation is actually needed. */
  cosignRotationNeeded?: boolean;
}

export interface AgentStatusResponse {
  merchant?: unknown;
  pendingTasks?: unknown;
  [key: string]: unknown;
}

export interface UnlockResponse {
  success: boolean;
  gasWalletAddress?: string;
  error?: string;
}

export interface SetupSeedResponse {
  success: boolean;
  token: string;
  gasWalletAddress: string;
  firstDepositAddress: string;
  notificationEmail?: string;
  devicePubkey?: string;
}

export interface AuthResponse {
  token?: string;
  error?: string;
  code?: string;
}

export interface GenerateSeedResponse {
  seedPhrase: string;
}

export interface ApiConfigResponse {
  url: string;
  hasKey: boolean;
  /** Masked preview of the stored API key for UI display (null when unset). */
  keyPreview: string | null;
}

export interface SecurityStatusResponse {
  twoFactorEnabled: boolean;
  totpProvisioned?: boolean;
  twoFactorEnforceable?: boolean;
  reprovisionPending?: boolean; // merchant clicked Sync but enclave hasn't processed yet
  reprovisionFailed?: boolean;  // reprovision failed after 3 attempts
  requireTwoFactorForProviderChanges: boolean;
  sensitiveAuthValid: boolean;
  sensitiveAuthExpiresAt?: string;
}

export interface ReauthResponse {
  success: boolean;
  expiresAt?: string;
  error?: string;
}

export interface BeginTwoFactorResponse {
  secret: string;
  otpauthUrl: string;
  error?: string;
}

export interface ConfirmTwoFactorResponse {
  success: boolean;
  error?: string;
}

export interface ExchangeConfig {
  providerId: string;
  apiBaseUrl?: string;
  hasApiKey?: boolean;
  hasApiSecret?: boolean;
  payoutProfileId?: string;
  allowlistRegistered?: boolean;
  signingEnabled?: boolean;
}

export interface SetExchangeConfigRequest {
  providerId: string;
  apiBaseUrl: string;
  apiKey: string;
  apiSecret?: string;
  signingEnabled?: boolean;
}

export interface SetExchangeConfigResponse {
  success?: boolean;
  code?: string;
  approvalId?: string;
}

export interface TestExchangeResponse {
  success: boolean;
  error?: string;
}

export interface ConversionStatusResponse {
  enabled: boolean;
}

export interface ConversionToggleRequest {
  providerId: string;
  enabled: boolean;
}

export interface ConversionToggleResponse {
  success?: boolean;
  code?: string;
  approvalId?: string;
}

export interface TransferPolicy {
  /** Matches agent's TransferPolicy type. Enclave normalizes to snake_case
   *  at the API boundary. `enabled` is always forced to true by the enclave
   *  on set_policy — policy can't be disabled (defense in depth). */
  enabled: boolean;
  enforceDestinationAllowlist: boolean;
  perTxCaps: Record<string, string>;
  perDayCaps: Record<string, string>;
}

export interface TransferPolicyResponse {
  success?: boolean;
  code?: string;
  approvalId?: string;
}

export interface GasWalletResponse {
  address: string;
  ethereumBalance?: string;
  polygonBalance?: string;
  tronAddress?: string;
  tronBalance?: string;
  error?: string;
}

export interface WalletAddressesResponse {
  gasWallet?: string;
  deposits: Array<{ index: number; address: string }>;
  tronGasWallet?: string;
  tronDeposits: Array<{ index: number; address: string }>;
}

export interface CosignStatusResponse {
  enabled: boolean;
  publicKey?: string;
  error?: string;
}

export interface CosignRequestBody {
  action: string;
  params: Record<string, unknown>;
  configVersion: number;
}

export interface CosignRequestResponse {
  approvalId: string;
  status: string;
}

export interface CosignApplyResponse {
  success: boolean;
  version?: number;
  action?: string;
  error?: string;
}

export interface CosignPendingApproval {
  id: string;
  action: string;
  params: Record<string, unknown>;
  configVersion: number;
  signature?: string;
  status?: string;
  requestedAt?: string;
}

export interface CosignPendingResponse {
  approvals: CosignPendingApproval[];
}

export interface ActivityEntry {
  taskId: string;
  type: string;
  status: string;
  message: string;
  timestamp: string;
  txHash?: string;
  network?: string;
  amount?: string;
  asset?: string;
  repeatCount?: number;
}

export interface ActivityHistoryResponse {
  history: ActivityEntry[];
}

export interface LogEntry {
  [key: string]: unknown;
}

export interface AutoLockResponse {
  minutes: number;
}

export interface RpcUrlsResponse {
  ETHEREUM?: string;
  POLYGON?: string;
  TRON?: string;
}

export interface ResetWalletResponse {
  code?: string;
  approvalId?: string;
}

export interface TransferLedgerResponse {
  ledger: unknown[];
}

// ─── API functions ───────────────────────────────────────────────────────────

// Health & status (public — no auth needed)
export const getHealth = () => request<HealthResponse>('GET', '/health');
export const getStatus = () => request<StatusResponse>('GET', '/status');
export const getAgentStatus = () => request<AgentStatusResponse>('GET', '/agent-status');
export const acknowledgeTotpSetup = (code: string) => request<{ success: boolean }>('POST', '/acknowledge-totp-setup', { code });
export const getLogs = () => request<ActivityEntry[]>('GET', '/logs');

// Auth — login with password + optional 2FA code, get session token (public — no auth needed)
export const auth = (password: string, code?: string, device?: {
  devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string;
}) =>
  request<AuthResponse>('POST', '/auth', {
    password,
    ...(code ? { code } : {}),
    ...(device || {}),
  });

// Seed management (public — needed during initial setup before token exists)
export const generateSeed = () => request<GenerateSeedResponse>('POST', '/generate-seed');
export const setupSeed = async (seedPhrase: string, password: string, setupToken?: string, mfaCode?: string, devicePubkey?: string, notificationEmail?: string, serverUrl?: string, apiKey?: string) => {
  const res = await request<SetupSeedResponse & { error?: string }>('POST', '/setup-seed', { seedPhrase, password, setupToken, mfaCode, devicePubkey, notificationEmail, serverUrl, apiKey });
  if (res.error) throw new ApiError(res.error, 200, res);
  return res;
};

// Auth
export const unlock = (password: string) =>
  request<UnlockResponse>('POST', '/unlock', { password });
export const lock = () => request<{ success: boolean }>('POST', '/lock');

// API config
export const getApiConfig = () => request<ApiConfigResponse>('GET', '/api-config');
export const setApiConfig = async (url: string, key: string) => {
  const res = await request<{ success: boolean; error?: string }>('POST', '/api-config', { url, key });
  if (res.error) throw new ApiError(res.error, 200, res);
  return res;
};
/**
 * Probe RIFT with the supplied URL+key (or, when either is blank, the stored
 * value). Does not persist anything — safe to call from the Test Connection
 * button without side effects.
 */
export const testApiConfig = (url?: string, key?: string) =>
  request<{ success: boolean; error?: string }>('POST', '/api-config/test', { url, key });

// Agent control
export const startAgent = async (password?: string, code?: string, notificationEmail?: string, devicePubkey?: string) => {
  const body: Record<string, unknown> = {};
  if (password) { body.password = password; body.code = code; }
  if (notificationEmail) body.notificationEmail = notificationEmail;
  if (devicePubkey) body.devicePubkey = devicePubkey;
  const res = await request<{ success: boolean; mode?: string; error?: string; totpUri?: string }>('POST', '/start', Object.keys(body).length ? body : undefined);
  if (res.error) throw new ApiError(res.error, 200, res);
  return res as { success: boolean; mode?: string; totpUri?: string };
};
export const stopAgent = () => request<{ success: boolean }>('POST', '/stop');
export const getTotpSetup = () => request<{ totpUri: string | null }>('GET', '/totp-setup');
export const pauseAgent = () => request<{ success: boolean; state?: string }>('POST', '/pause');
// Activate no longer requires a TOTP code (2026-06-16 friction reduction —
// see server /activate). One-click; session-auth gated.
export const activateAgent = () =>
  request<{ success: boolean; state?: string; error?: string; code?: string }>('POST', '/activate', {});
export const resetPassword = (params: {
  totpCode: string; newPassword: string;
  devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
}) => request<{ success: boolean; error?: string }>('POST', '/reset-password', params);

// TOTP reprovision (lost authenticator — RIFT cosign flow)
export const requestTotpReprovision = (params: {
  email: string;
  devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string;
}) => request<{ success: boolean; requestId?: string; approvalId?: string; expiresAt?: number; message?: string; error?: string }>('POST', '/request-totp-reprovision', params);

export const reprovisionTotp = (params: {
  emailOtp: string; requestId: string; approvalId: string;
  devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string;
}) => request<{ success: boolean; totpUri?: string; pending?: boolean; error?: string }>('POST', '/reprovision-totp', params);

export const confirmTotpReprovision = (totpCode: string) =>
  request<{ success: boolean; error?: string }>('POST', '/confirm-totp-reprovision', { totpCode });

// ─── Trusted Devices (Pillar 8) ───

export interface DeviceChallengeResponse {
  nonce: string;
  expiresAt: number;
}

export interface DeviceStatusResponse {
  status: 'APPROVED' | 'PENDING_EMAIL_VERIFICATION' | 'UNKNOWN';
  message?: string;
}

export type DeviceChallengeAction = 'device-status' | 'auth' | 'password_reset' | 'totp_reprovision_request' | 'cosign_rotation_request' | 'cosign_rotation' | 'remove_beneficiary';
export const getDeviceChallenge = (pubkey: string, action: DeviceChallengeAction) =>
  request<DeviceChallengeResponse>('POST', '/auth/challenge', { pubkey, action });

export const checkDeviceStatus = (pubkey: string, nonce: string, expiresAt: number, signature: string) =>
  request<DeviceStatusResponse>('POST', '/device-status', { pubkey, nonce, expiresAt, signature });

export const verifyDevice = (pubkey: string, emailOtp: string) =>
  request<{ status: string }>('POST', '/device-verify', { pubkey, emailOtp });

// ─── Device Management (Pillar 8) ───

export interface TrustedDeviceInfo {
  pubkey: string;
  label: string;
  ip: string;
  addedAt: number;
}

export const getDevices = () =>
  request<{ devices: TrustedDeviceInfo[] }>('GET', '/devices');

export const revokeDevice = (pubkey: string) =>
  request<{ success?: boolean; code?: string; approvalId?: string }>('POST', '/revoke-device', { pubkey });

// ─── Notification Config ───
export interface NotificationConfig {
  merchantEmail: string | null;
  fromAddress: string | null;
  hasResendKey: boolean;
}
export const getNotificationConfig = () => request<NotificationConfig>('GET', '/notification-config');
export const setNotificationConfig = (config: { merchantEmail: string; fromAddress?: string; resendApiKey?: string }) =>
  request<{ success?: boolean; code?: string; approvalId?: string }>('POST', '/notification-config', config);

// RPC URLs
export const getRpcUrls = () => request<RpcUrlsResponse>('GET', '/rpc-urls');
export const setRpcUrls = (urls: Partial<RpcUrlsResponse>) =>
  request<{ success: boolean }>('POST', '/rpc-urls', urls);

// Security
export const getSecurityStatus = () => request<SecurityStatusResponse>('GET', '/security-status');
export const reauthSensitive = (password: string, code?: string) =>
  request<ReauthResponse>('POST', '/reauth-sensitive', { password, code });

// Two-factor — managed via RIFT dashboard, no local endpoints needed

// Exchange config
export const getExchangeConfig = (id: string) =>
  request<ExchangeConfig | null>('GET', `/exchange-config/${id}`);
export const setExchangeConfig = (config: SetExchangeConfigRequest) =>
  request<SetExchangeConfigResponse>('POST', '/exchange-config', config);
export const deleteExchangeConfig = (id: string) =>
  request<{ success?: boolean; code?: string }>('DELETE', `/exchange-config/${id}`);
export const testExchangeConfig = (id: string) =>
  request<TestExchangeResponse>('POST', `/test-exchange/${id}`);

// Conversion toggle
export const getConversionStatus = (id: string) =>
  request<ConversionStatusResponse>('GET', `/conversion/${id}`);
export const setConversionEnabled = (providerId: string, enabled: boolean) =>
  request<ConversionToggleResponse>('POST', '/conversion', { providerId, enabled });

// Transfer policy
export const getTransferPolicy = () => request<TransferPolicy>('GET', '/transfer-policy');
export const setTransferPolicy = (policy: TransferPolicy) =>
  request<TransferPolicyResponse>('POST', '/transfer-policy', policy);

// Gas wallet
export const getGasWallet = () => request<GasWalletResponse>('GET', '/gas-wallet');

// Wallet addresses
export const getWalletAddresses = () => request<WalletAddressesResponse>('GET', '/wallet-addresses');

// Co-sign
export const getCosignStatus = () => request<CosignStatusResponse>('GET', '/cosign-status');
export const cosignRequest = (body: CosignRequestBody) =>
  request<CosignRequestResponse>('POST', '/cosign-request', body);
export const cosignApply = (approvalId: string, totpCode: string) =>
  request<CosignApplyResponse>('POST', '/cosign-apply', { approvalId, totpCode });
export const getCosignPending = () => request<CosignPendingResponse>('GET', '/cosign-pending');
export const cosignDismiss = (id: string) =>
  request<{ success: boolean }>('POST', `/cosign-dismiss/${id}`);

// Activity & logs
export const getActivityHistory = () =>
  request<ActivityHistoryResponse>('GET', '/activity-history');
export const clearRecentLogs = () =>
  request<{ success: boolean }>('DELETE', '/logs');
export const getTransferLedger = () =>
  request<TransferLedgerResponse>('GET', '/transfer-ledger');

// Task management
export const dismissTask = (taskId: string) =>
  request<{ success: boolean }>('POST', '/dismiss-task', { taskId });
export const reopenTask = (taskId: string) =>
  request<{ success: boolean }>('POST', '/reopen-task', { taskId });

// Auto-lock
export const getAutoLockMinutes = () => request<AutoLockResponse>('GET', '/auto-lock-minutes');
export const setAutoLockMinutes = (minutes: number) =>
  request<{ success: boolean }>('POST', '/auto-lock-minutes', { minutes });

// Reset wallet (cosign-only)
export const resetWallet = () =>
  request<ResetWalletResponse>('POST', '/reset-wallet');

// ─── Fiat beneficiaries (Pillar 7 sealed allowlist) ───────────────────────
export interface FiatBeneficiarySummary {
  id: string;
  rail: 'WBGEL_PAYUNICARD_BANK_TRANSFER' | 'GEUSD_PAYUNICARD_BANK_TRANSFER' | string;
  iban_last4: string;
  beneficiary_first?: string;
  beneficiary_last?: string;
  tin?: string;
  nickname: string;
  daily_cap?: string;
  per_tx_cap?: string;
  created_at: number;
  last_edited_at?: number;
  last_cosign_request_id?: string;
  // Joined from RIFT's mirror by the agent — true means this is the
  // pre-selected option in invoice creation for this rail. Metadata
  // only, switching it doesn't go through enclave/cosign.
  is_default_for_rail?: boolean;
}
export interface BeneficiariesListResponse {
  beneficiaries: FiatBeneficiarySummary[];
  bankTransferEnabled: Record<string, boolean>;
  error?: string;
}

export interface AddBeneficiaryRequest {
  id?: string;
  rail: string;
  iban: string;
  beneficiary_first?: string;
  beneficiary_last?: string;
  tin?: string;
  nickname?: string;
  daily_cap?: string;
  per_tx_cap?: string;
}

export const listBeneficiaries = () =>
  request<BeneficiariesListResponse>('GET', '/beneficiaries');
export const addBeneficiary = (body: AddBeneficiaryRequest) =>
  request<{ success?: boolean; code?: string }>('POST', '/beneficiaries', body);
export const editBeneficiary = (id: string, body: AddBeneficiaryRequest) =>
  request<{ success?: boolean; code?: string }>('PUT', `/beneficiaries/${id}`, body);
/**
 * Remove a beneficiary via the direct (non-cosign) path. Caller must
 * supply a fresh TOTP code AND a v2 action-bound device signature
 * (use signRemoveBeneficiaryChallenge from lib/device-keys).
 */
export const removeBeneficiary = (id: string, body: {
  totpCode: string;
  devicePubkey: string;
  deviceNonce: string;
  deviceExpiresAt: number;
  deviceSignature: string;
}) =>
  request<{ success?: boolean; code?: string }>('DELETE', `/beneficiaries/${id}`, body);

// ─── Refund authorization (Pillar 8 — cosign refunds need a live enclave TOTP) ───
export interface PendingRefund {
  taskId: string;
  refundAmount: string | null;
  asset: string | null;
  network: string | null;
  toAddress: string | null;
  reason: string | null;
  invoiceId: string | null;
}
/** Refunds awaiting the merchant's enclave TOTP to execute. */
export const getPendingRefunds = () =>
  request<{ refunds: PendingRefund[] }>('GET', '/refunds/pending');
/** Authorize one pending refund with a fresh authenticator code. */
export const authorizeRefund = (taskId: string, totpCode: string) =>
  request<{ success?: boolean; message?: string; code?: string }>('POST', '/refunds/authorize', { taskId, totpCode });
export const setBankTransferEnabled = (provider: string, enabled: boolean) =>
  request<{ success?: boolean; code?: string }>('POST', '/bank-transfer-toggle', { provider, enabled });
export const setBeneficiaryDefault = (id: string) =>
  request<{ success: boolean; alreadyDefault?: boolean }>('POST', `/beneficiaries/${id}/default`);

// Update
export interface UpdateStatusResponse {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
}

export const getUpdateStatus = (force?: boolean) => request<UpdateStatusResponse>('GET', force ? '/update-status?force' : '/update-status');
export const triggerUpdate = () => request<{ success?: boolean; jobId?: string; error?: string }>('POST', '/update');

// Deferred MFA for updates (install.sh signals when MFA is needed after enclave build)
export interface UpdateMfaStatus { mfaNeeded: boolean; mfaVerifying?: boolean; pcr0: string | null; jobId: string | null; error: string | null; running: boolean; }
export const getUpdateMfaStatus = () => request<UpdateMfaStatus>('GET', '/update-mfa-status');
export const submitUpdateMfaCode = (mfaCode: string, jobId: string) => request<{ success?: boolean; error?: string }>('POST', '/update-mfa-code', { mfaCode, jobId });

// Cosign pubkey rotation (emergency re-pair when RIFT cosign was reset)
export interface RequestCosignRotationResponse {
  success: boolean;
  requestId: string;
  newPubkey: string;
  expiresAt: number; // ms
  message: string;
}
export const requestCosignRotation = (body: {
  devicePubkey: string;
  deviceNonce: string;
  deviceExpiresAt: number;
  deviceSignature: string;
}) => request<RequestCosignRotationResponse>('POST', '/request-cosign-rotation', body);

export const rotateCosign = (body: {
  requestId: string;
  emailOtp: string;
  riftPassword: string;
  riftTotpCode: string;
  enclaveTotpCode: string;
  devicePubkey: string;
  deviceNonce: string;
  deviceExpiresAt: number;
  deviceSignature: string;
}) => request<{ success: boolean; newPubkey: string }>('POST', '/rotate-cosign', body);

