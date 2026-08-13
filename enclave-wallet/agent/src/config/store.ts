import { createHash, randomBytes, createCipheriv, createDecipheriv, pbkdf2Sync } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// ─── Types (identical to wallet-agent/store/config.ts) ───

export interface ExchangeConfig {
  providerId: string;
  apiBaseUrl: string;
  apiKey: string;
  apiSecret?: string;
  payoutProfileId?: string;
  /**
   * Coinmania request-signing (security hardening Phase 2). Host-visible
   * flag mirroring the "request signing" toggle on the Coinmania API key.
   * When true, every request is signed HMAC-SHA256 inside the enclave (the
   * secret never touches the host). The secret itself lives only in the
   * enclave; this flag lets the host decide whether to attach the signing
   * hook without seeing the secret. Requires an enclave with hmac_sign_v2
   * (v3.9.0+) — do not enable against an older PCR0 build.
   */
  signingEnabled?: boolean;
}

export type VaspConfig = ExchangeConfig & { apiSecret: string };

export type TaskExecutionState = {
  type: 'forward' | 'refund' | 'fiat-withdraw' | 'coinmania-fiat-withdraw';
  updatedAt: string;
  vaspProviderId?: string;
  vaspDepositAddress?: string;
  exchangeBaseUrl?: string;
  forwardTxHash?: string;
  forwardTxSentAt?: string;
  forwardTxConfirmedAt?: string;
  vaspConversionId?: string;
  vaspPayoutId?: string;
  conversionAttempts?: number;
  conversionRetryAt?: string | null;
  conversionLastError?: string | null;
  mainToSpotTransferred?: boolean;
  spotToMainTransferred?: boolean;
  convertedAmount?: string;
  // Limit order state (for crash recovery of two-hop conversions)
  hop1OrderId?: string;
  hop1Market?: string;
  hop1Received?: string;
  hop2OrderId?: string;
  hop2Market?: string;
  sendAmountHuman?: string;
  forwardedAt?: string;
  preForwardBalance?: string;
  depositAttribution?: {
    preForwardBalance: string;
    currentBalance: string;
    actualIncrease: string;
    expectedAmount: string;
    deltaPercent: string;
    attributedAt: string;
  };
  // Signed raw tx for broadcast retry when enclave dedup blocks re-signing
  signedRawTx?: string;
  refundTxHash?: string;
  refundTxSentAt?: string;
  refundTxConfirmedAt?: string;
  // Fiat-withdraw: uniqueIds whose submit was 4xx-REJECTED by WhiteBIT.
  // Persisted (unlike the in-memory map) so an agent restart can't
  // resurrect a rejected signing as a recoverable in-flight withdrawal
  // via the enclave's 6h dedup (which would poll history for 30 min for
  // a record that never existed).
  rejectedUniqueIds?: string[];
  // Coinmania fiat-withdraw crash recovery. Coinmania mints the request
  // guid only in the CREATE response and accepts no client idempotency key,
  // so the guid is persisted here the instant create returns — before the
  // execute call — so a crash after create can resume at execute instead of
  // re-creating (which the enclave 6h dedup would refuse anyway, stranding
  // the withdrawal). `coinmaniaWithdrawExecuted` guards against a double
  // execute after a crash between execute and the RIFT report.
  coinmaniaWithdrawGuid?: string;
  coinmaniaWithdrawExecuted?: boolean;
  coinmaniaWithdrawUniqueId?: string;
  // ISO time the withdrawal was first observed DISPATCHED at Coinmania. Until
  // the terminal status codes are mapped (they poll as DISPATCHED), a reverted
  // withdrawal is indistinguishable from an in-flight one; if it stays
  // DISPATCHED far too long we escalate the Activity log so the merchant checks
  // manually (audit H1). Durable so the timer survives agent restarts.
  coinmaniaWithdrawFirstDispatchAt?: string;
  // Refund: consecutive attempts that found the deposit address empty.
  // After 5 counted attempts (rate-limited to one per minute, so ≥5 min
  // total), the refund is reported permanently failed (NO_BALANCE)
  // instead of retrying forever against an already-swept address.
  noBalanceAttempts?: number;
  noBalanceLastAt?: string;
};

export type TransferPolicy = {
  enabled: boolean;
  enforceDestinationAllowlist: boolean;
  perTxCaps: Record<string, string>;
  perDayCaps: Record<string, string>;
};

export type TransferLedgerEntry = {
  id: string;
  createdAt: string;
  dayUtc: string;
  type: 'forward' | 'refund';
  providerId?: string;
  asset: string;
  network: string;
  amount: string;
  amountAtomic?: string;
  decimals?: number;
  toAddress: string;
  txHash: string;
  status: 'confirmed';
};

export type LogEntry = {
  taskId: string;
  type: string;
  status: string;
  message: string;
  txHashes?: Record<string, string>;
  network?: string;
  timestamp: string;
  repeatCount?: number;
  firstTimestamp?: string;
};

// ─── Sensitive data blob (encrypted at rest) ───

interface SensitiveData {
  // `vault` field removed with the local-mode wipe — the agent no longer
  // encrypts a local HD seed. All seed material lives inside the enclave,
  // KMS-encrypted under a PCR0-bound key. On load, any legacy `vault` field
  // in an existing on-disk blob is ignored (JSON deserialize tolerates it).
  exchangeConfigs: Record<string, ExchangeConfig>;
  taskStates: Record<string, TaskExecutionState>;
  transferPolicy: TransferPolicy;
  transferLedger: TransferLedgerEntry[];
}

// ─── Persisted file schema ───

interface ConfigFile {
  version: number;
  apiUrl: string;
  apiKey: string;
  rpcUrls: { ETHEREUM: string; POLYGON: string; TRON: string };
  autoLockMinutes: number;
  conversionEnabled: Record<string, boolean>;
  requireTwoFactorForProviderChanges: boolean;
  // Plain-text flag readable even when sensitive store is locked (for login screen 2FA detection)
  twoFactorEnabledFlag: boolean;
  // Set true only when user enters a valid TOTP code during setup (proves they scanned the QR).
  // The real gate for setup completion — without this, dashboard access is blocked server-side.
  totpSetupAcknowledged: boolean;
  logs: LogEntry[];
  activityHistory: LogEntry[];
  sensitive: {
    salt: string;
    iv: string;
    tag: string;
    ciphertext: string;
  } | null;
  // v2: DEK-based encryption for non-destructive password recovery
  sensitiveV2: {
    passwordWrappedDek: { salt: string; iv: string; tag: string; ciphertext: string };
    enclaveSealedDek: string; // hex, from enclave SealDek
    payload: { iv: string; tag: string; ciphertext: string }; // sensitive data encrypted with DEK
  } | null;
  // Encrypted enclave config snapshot (TOTP, allowlist, policy — persisted across restarts)
  enclaveSnapshot: string | null;
}

// ─── Defaults ───

const DEFAULT_TRANSFER_POLICY: TransferPolicy = {
  enabled: false,
  enforceDestinationAllowlist: true,
  perTxCaps: {
    'ETH:ETHEREUM': '5',
    'MATIC:POLYGON': '50000',
    'USDT:ETHEREUM': '25000',
    'USDT:POLYGON': '50000',
    'USDC:ETHEREUM': '25000',
    'USDC:POLYGON': '50000',
    'USDT:TRON': '50000',
    'USDC:TRON': '50000',
    'TRX:TRON': '50000',
  },
  perDayCaps: {
    'ETH:ETHEREUM': '25',
    'MATIC:POLYGON': '250000',
    'USDT:ETHEREUM': '100000',
    'USDT:POLYGON': '200000',
    'USDC:ETHEREUM': '100000',
    'USDC:POLYGON': '200000',
    'USDT:TRON': '200000',
    'USDC:TRON': '200000',
    'TRX:TRON': '200000',
  },
};

const DEFAULT_SENSITIVE: SensitiveData = {
  exchangeConfigs: {},
  taskStates: {},
  transferPolicy: DEFAULT_TRANSFER_POLICY,
  transferLedger: [],
};

const DEFAULT_CONFIG: ConfigFile = {
  version: 1,
  apiUrl: 'https://rift.ge',
  apiKey: '',
  rpcUrls: { ETHEREUM: '', POLYGON: '', TRON: '' },
  autoLockMinutes: 1440, // 1 day — enclave mode keeps seed in hardware, lock just stops task processing
  conversionEnabled: {},
  requireTwoFactorForProviderChanges: true,
  twoFactorEnabledFlag: false,
  totpSetupAcknowledged: false,
  logs: [],
  activityHistory: [],
  sensitive: null,
  sensitiveV2: null,
  enclaveSnapshot: null,
};

// ─── Paths ───

function getConfigDir(): string {
  return process.env.RIFT_AGENT_CONFIG_DIR || join(homedir(), '.rift-agent');
}

function getConfigPath(): string {
  return join(getConfigDir(), 'config.json');
}

function getMachineKeyPath(): string {
  return join(getConfigDir(), '.machine-key');
}

function getApiTokenPath(): string {
  return join(getConfigDir(), '.api-token');
}

// ─── Machine key (binds config to this machine) ───

function getMachineKey(): Buffer {
  const keyPath = getMachineKeyPath();
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (existsSync(keyPath)) {
    return Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'hex');
  }

  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString('hex'), { mode: 0o600 });
  return key;
}

// ─── Sensitive encryption (AES-256-GCM with PBKDF2-derived key) ───

const PBKDF2_ITERATIONS = 600_000;

function deriveSensitiveKey(password: string, salt: Buffer): Buffer {
  return pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 32, 'sha512');
}

function encryptSensitive(data: SensitiveData, password: string): ConfigFile['sensitive'] {
  const salt = randomBytes(32);
  const key = deriveSensitiveKey(password, salt);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ciphertext: encrypted.toString('hex'),
  };
}

function decryptSensitive(blob: NonNullable<ConfigFile['sensitive']>, password: string): SensitiveData {
  const salt = Buffer.from(blob.salt, 'hex');
  const key = deriveSensitiveKey(password, salt);
  const iv = Buffer.from(blob.iv, 'hex');
  const tag = Buffer.from(blob.tag, 'hex');
  const ciphertext = Buffer.from(blob.ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

// ─── DEK-based encryption (v2) ───

function generateDek(): Buffer {
  return randomBytes(32);
}

function wrapDekWithPassword(dek: Buffer, password: string): { salt: string; iv: string; tag: string; ciphertext: string } {
  const salt = randomBytes(32);
  const key = deriveSensitiveKey(password, salt);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { salt: salt.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex'), ciphertext: encrypted.toString('hex') };
}

function unwrapDekWithPassword(wrapped: { salt: string; iv: string; tag: string; ciphertext: string }, password: string): Buffer {
  const salt = Buffer.from(wrapped.salt, 'hex');
  const key = deriveSensitiveKey(password, salt);
  const iv = Buffer.from(wrapped.iv, 'hex');
  const tag = Buffer.from(wrapped.tag, 'hex');
  const ciphertext = Buffer.from(wrapped.ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function encryptWithDek(data: SensitiveData, dek: Buffer): { iv: string; tag: string; ciphertext: string } {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('hex'), tag: tag.toString('hex'), ciphertext: encrypted.toString('hex') };
}

function decryptWithDek(blob: { iv: string; tag: string; ciphertext: string }, dek: Buffer): SensitiveData {
  const iv = Buffer.from(blob.iv, 'hex');
  const tag = Buffer.from(blob.tag, 'hex');
  const ciphertext = Buffer.from(blob.ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', dek, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

// ─── In-memory state ───

let configCache: ConfigFile = { ...DEFAULT_CONFIG };
let sensitiveCache: SensitiveData | null = null;
let sensitivePassword: string | null = null;
let activeDek: Buffer | null = null; // DEK in memory (v2 mode)

// ─── File I/O ───

function readConfig(): ConfigFile {
  const path = getConfigPath();
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  try {
    const raw = readFileSync(path, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfig(): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = getConfigPath();
  const tmpPath = path + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(configCache, null, 2), { mode: 0o600 });
  renameSync(tmpPath, path);
}

function persistSensitive(): void {
  if (!sensitiveCache || !sensitivePassword) return;
  if (activeDek && configCache.sensitiveV2?.enclaveSealedDek) {
    // v2: encrypt with DEK, re-wrap DEK with password
    configCache.sensitiveV2 = {
      passwordWrappedDek: wrapDekWithPassword(activeDek, sensitivePassword),
      enclaveSealedDek: configCache.sensitiveV2.enclaveSealedDek,
      payload: encryptWithDek(sensitiveCache, activeDek),
    };
    configCache.sensitive = null; // clear v1
  } else {
    // v1 fallback (pre-migration or no enclave)
    configCache.sensitive = encryptSensitive(sensitiveCache, sensitivePassword);
  }
  writeConfig();
}

// ─── Initialize ───

export function initConfigStore(): void {
  configCache = readConfig();
  console.log(`[config] autoLockMinutes: ${configCache.autoLockMinutes}`);
  // Reset conversion retries on startup
  if (sensitiveCache) {
    resetAllConversionRetries();
  }
}

// ─── Sensitive store lock/unlock ───

/** Verify password without unlocking the store. Throws on wrong password. */
export function verifySensitiveStorePassword(password: string): boolean {
  if (!configCache.sensitive) {
    // No sensitive blob yet — any password is valid (first setup)
    return true;
  }
  decryptSensitive(configCache.sensitive, password); // throws on wrong password
  return true;
}

export function unlockSensitiveStore(password: string): void {
  // v2: DEK-based encryption
  if (configCache.sensitiveV2) {
    const dek = unwrapDekWithPassword(configCache.sensitiveV2.passwordWrappedDek, password);
    sensitiveCache = decryptWithDek(configCache.sensitiveV2.payload, dek);
    sensitivePassword = password;
    activeDek = dek;
    resetAllConversionRetries();
    return;
  }
  // v1: direct password encryption
  if (!configCache.sensitive) {
    // First time: create empty sensitive blob
    sensitiveCache = { ...DEFAULT_SENSITIVE };
    sensitivePassword = password;
    persistSensitive();
    return;
  }
  sensitiveCache = decryptSensitive(configCache.sensitive, password);
  sensitivePassword = password;
  resetAllConversionRetries();
}

/** Verify password works for either v1 or v2. */
export function verifySensitiveStorePasswordV2(password: string): boolean {
  if (configCache.sensitiveV2) {
    unwrapDekWithPassword(configCache.sensitiveV2.passwordWrappedDek, password); // throws on wrong password
    return true;
  }
  return verifySensitiveStorePassword(password);
}

export function lockSensitiveStore(): void {
  // Persist before locking
  if (sensitiveCache && sensitivePassword) {
    persistSensitive();
  }
  sensitiveCache = null;
  activeDek = null;
  // NOTE: JS strings are immutable — can't be zeroed in V8 heap.
  // Setting to null allows GC to collect, but forensic memory dump could recover.
  // In production, the enclave holds the seed (not agent memory), so this is acceptable.
  sensitivePassword = null;
}

export function isSensitiveUnlocked(): boolean {
  return sensitiveCache !== null;
}

/**
 * Migrate from v1 (password-direct) to v2 (DEK-based) encryption.
 * Call after unlocking the sensitive store + connecting to enclave.
 * Returns the DEK hex for the enclave to seal.
 */
export function migrateToV2(): { dekHex: string } | null {
  // If v2 exists but enclaveSealedDek is empty, return the active DEK for sealing retry
  if (configCache.sensitiveV2 && !configCache.sensitiveV2.enclaveSealedDek && activeDek) {
    return { dekHex: activeDek.toString('hex') };
  }
  if (configCache.sensitiveV2 && configCache.sensitiveV2.enclaveSealedDek) return null; // fully migrated
  if (!sensitiveCache || !sensitivePassword) return null; // store not loaded
  const dek = generateDek();
  activeDek = dek;
  // Persist with v2 format (enclaveSealedDek will be set after enclave seals it)
  configCache.sensitiveV2 = {
    passwordWrappedDek: wrapDekWithPassword(dek, sensitivePassword),
    enclaveSealedDek: '', // placeholder — set after enclave seals
    payload: encryptWithDek(sensitiveCache, dek),
  };
  configCache.sensitive = null; // clear v1
  writeConfig();
  return { dekHex: dek.toString('hex') };
}

/** Store the enclave-sealed DEK after SealDek returns. */
export function setEnclaveSealedDek(sealedDek: string): void {
  if (!configCache.sensitiveV2) throw new Error('Not in v2 mode');
  configCache.sensitiveV2.enclaveSealedDek = sealedDek;
  writeConfig();
}

/** Get the enclave-sealed DEK for password recovery. */
export function getEnclaveSealedDek(): string | null {
  return configCache.sensitiveV2?.enclaveSealedDek || null;
}

/**
 * Reset password using enclave-unsealed DEK (non-destructive recovery).
 * Called after enclave verifies trusted device + TOTP and returns the plaintext DEK.
 */
export function resetPasswordWithDek(dekHex: string, newPassword: string): void {
  const dek = Buffer.from(dekHex, 'hex');
  if (dek.length !== 32) throw new Error('Invalid DEK length');
  // Decrypt sensitive data with the recovered DEK
  if (!configCache.sensitiveV2) throw new Error('Not in v2 mode');
  sensitiveCache = decryptWithDek(configCache.sensitiveV2.payload, dek);
  sensitivePassword = newPassword;
  activeDek = dek;
  // Re-wrap DEK with new password and persist
  persistSensitive();
}

/**
 * Legacy reset: re-encrypt in-memory store with new password.
 * Only works if sensitiveCache is loaded. Blocks if locked.
 */
export function resetSensitiveWithNewPassword(newPassword: string): void {
  if (!sensitiveCache) {
    throw new Error('STORE_LOCKED: Log in first to load your settings, then reset the password.');
  }
  sensitivePassword = newPassword;
  persistSensitive();
}

/** Check if using v2 DEK-based encryption (fully migrated with sealed DEK). */
export function isV2Encryption(): boolean {
  return configCache.sensitiveV2 !== null && !!configCache.sensitiveV2.enclaveSealedDek;
}

function requireSensitive(): SensitiveData {
  if (!sensitiveCache) throw new Error('Sensitive store is locked');
  return sensitiveCache;
}

// ─── Local API token (for TUI authentication) ───

export function getOrCreateApiToken(): string {
  const tokenPath = getApiTokenPath();
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (existsSync(tokenPath)) {
    return readFileSync(tokenPath, 'utf8').trim();
  }

  const token = 'rift_local_' + randomBytes(24).toString('hex');
  writeFileSync(tokenPath, token, { mode: 0o600 });
  return token;
}

// ─── API Config ───

export function getApiConfig(): { url: string; key: string } {
  return {
    url: configCache.apiUrl,
    key: configCache.apiKey,
  };
}

/** KMS key ARN written by the install script (production enclave mode). */
export function getKmsKeyArn(): string | undefined {
  return (configCache as unknown as Record<string, unknown>).kmsKeyArn as string | undefined;
}

/** AWS region written by the install script. */
export function getAwsRegion(): string | undefined {
  return (configCache as unknown as Record<string, unknown>).awsRegion as string | undefined;
}

/** KMS-encrypted seed blob (hex). Only the enclave with correct PCR0 can decrypt. */
export function getKmsSeedBlob(): string | undefined {
  return (configCache as unknown as Record<string, unknown>).kmsSeedBlob as string | undefined;
}

export function setKmsSeedBlob(blob: string): void {
  (configCache as unknown as Record<string, unknown>).kmsSeedBlob = blob;
  // Invalidate enclave snapshot — old snapshot belongs to the previous seed
  configCache.enclaveSnapshot = null;
  writeConfig();
}

export function clearKmsSeedBlob(): void {
  delete (configCache as unknown as Record<string, unknown>).kmsSeedBlob;
  writeConfig();
}

// ─── Stored xpubs (for re-registration after enclave restart) ───

export function getStoredXpubs(): { evmXpub: string; tronXpub: string } {
  const c = configCache as unknown as Record<string, unknown>;
  return {
    evmXpub: (c.storedEvmXpub as string) || '',
    tronXpub: (c.storedTronXpub as string) || '',
  };
}

// ─── Provider allowlist status (persists across restarts) ───

export function getProviderAllowlistStatus(): Set<string> {
  const c = configCache as unknown as Record<string, unknown>;
  const arr = c.providerAllowlistRegistered as string[] | undefined;
  return new Set(arr || []);
}

export function setProviderAllowlistStatus(registered: Set<string>): void {
  const c = configCache as unknown as Record<string, unknown>;
  c.providerAllowlistRegistered = Array.from(registered);
  writeConfig();
}

export function setStoredXpubs(evmXpub: string, tronXpub: string): void {
  const c = configCache as unknown as Record<string, unknown>;
  c.storedEvmXpub = evmXpub;
  c.storedTronXpub = tronXpub;
  writeConfig();
}

export function setApiConfig(url: string, key: string): void {
  configCache.apiUrl = url;
  configCache.apiKey = key;
  writeConfig();
}

// ─── RPC URLs ───

export function getRpcUrls(): Record<string, string> {
  return { ...configCache.rpcUrls };
}

export function setRpcUrls(urls: { ETHEREUM?: string; POLYGON?: string; TRON?: string }): void {
  configCache.rpcUrls = { ...configCache.rpcUrls, ...urls };
  writeConfig();
}

// ─── Auto-lock ───

export function getAutoLockMinutes(): number {
  return configCache.autoLockMinutes;
}

export function setAutoLockMinutes(minutes: number): void {
  configCache.autoLockMinutes = minutes;
  writeConfig();
}

// ─── Logs ───

export function addLog(log: LogEntry): void {
  configCache.logs = mergeOrPrepend(configCache.logs, log).slice(0, 100);
  configCache.activityHistory = mergeOrPrepend(configCache.activityHistory, log).slice(0, 500);
  writeConfig();
}

export function getLogs(): LogEntry[] {
  return configCache.logs;
}

export function clearLogs(): void {
  configCache.logs = [];
  writeConfig();
}

// ─── Activity History (permanent, 500 cap) ───

/**
 * Strip numbers, hex hashes, and amounts from a message to produce a stable phase key.
 * E.g. "Confirming deposit (3/100)" → "confirming deposit"
 */
function messagePhaseKey(msg: string): string {
  return msg
    .replace(/\(.*?\)/g, '')           // Remove parenthesized content
    .replace(/0x[a-f0-9]+/gi, '')      // Remove hex hashes
    .replace(/[\d.]+/g, '')            // Remove numbers
    .replace(/\s+/g, ' ')             // Collapse whitespace
    .trim()
    .toLowerCase();
}

/**
 * Merge or prepend a log entry into the activity history.
 * For waiting/progress: merge by taskId + status + phase key (same phase merges, different phases stay separate).
 * For success/error: merge by taskId + exact message + status (strict dedup).
 */
function mergeOrPrepend(history: LogEntry[], entry: LogEntry): LogEntry[] {
  const phaseKey = messagePhaseKey(entry.message);
  const isProgressLike = entry.status === 'waiting' || entry.status === 'progress';

  const matchIdx = history.findIndex((e) => {
    if (e.taskId !== entry.taskId) return false;
    if (isProgressLike) {
      return e.status === entry.status && messagePhaseKey(e.message) === phaseKey;
    }
    return e.status === entry.status && e.message === entry.message;
  });

  if (matchIdx >= 0) {
    // Merge: update timestamp and message, track repeat count, move to front
    const prev = history[matchIdx];
    const merged: LogEntry = {
      ...prev,
      timestamp: entry.timestamp,
      message: entry.message,
      repeatCount: (prev.repeatCount ?? 1) + 1,
      firstTimestamp: prev.firstTimestamp ?? prev.timestamp,
    };
    if (entry.txHashes) merged.txHashes = { ...prev.txHashes, ...entry.txHashes };
    const result = [...history];
    result.splice(matchIdx, 1);
    result.unshift(merged);
    return result;
  }

  return [entry, ...history];
}

export function addActivityHistory(entry: LogEntry): void {
  configCache.activityHistory = mergeOrPrepend(configCache.activityHistory, entry).slice(0, 500);
  writeConfig();
}

export function getActivityHistory(): LogEntry[] {
  return configCache.activityHistory;
}

// activityHistory is permanent — no clear function (tasks page depends on it)

// ─── VASP Config (backwards-compat) ───

export function getVaspConfig(): VaspConfig | null {
  const sensitive = requireSensitive();
  const c = sensitive.exchangeConfigs?.whitebit ?? null;
  if (!c || !c.apiKey || !c.apiSecret) return null;
  return c as VaspConfig;
}

export function setVaspConfig(config: VaspConfig | null): void {
  const sensitive = requireSensitive();
  if (!config) {
    delete sensitive.exchangeConfigs.whitebit;
    persistSensitive();
    return;
  }
  sensitive.exchangeConfigs[config.providerId] = {
    providerId: config.providerId,
    apiBaseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
    payoutProfileId: config.payoutProfileId,
  };
  persistSensitive();
}

// ─── Exchange Config (multi-provider) ───

export function getExchangeConfig(providerId: string): ExchangeConfig | null {
  const sensitive = requireSensitive();
  return sensitive.exchangeConfigs[providerId] ?? null;
}

export function setExchangeConfig(providerId: string, config: ExchangeConfig | null): void {
  const sensitive = requireSensitive();
  if (!config) {
    delete sensitive.exchangeConfigs[providerId];
    persistSensitive();
    return;
  }
  sensitive.exchangeConfigs[providerId] = config;
  persistSensitive();
}

export function listExchangeConfigs(): ExchangeConfig[] {
  const sensitive = requireSensitive();
  return Object.values(sensitive.exchangeConfigs);
}

// ─── Task States (idempotent execution) ───

export function getTaskState(taskId: string): TaskExecutionState | null {
  const sensitive = requireSensitive();
  return sensitive.taskStates[taskId] ?? null;
}

export function upsertTaskState(taskId: string, patch: Partial<TaskExecutionState>): TaskExecutionState {
  const sensitive = requireSensitive();
  const prev = sensitive.taskStates[taskId] ?? {
    type: patch.type ?? 'forward',
    updatedAt: new Date().toISOString(),
  };
  const next: TaskExecutionState = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  sensitive.taskStates[taskId] = next;

  // Bound memory: keep at most 200 task states
  const entries = Object.entries(sensitive.taskStates);
  if (entries.length > 200) {
    entries.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt));
    sensitive.taskStates = Object.fromEntries(entries.slice(0, 200));
  }

  persistSensitive();
  return next;
}

export function clearTaskState(taskId: string): void {
  const sensitive = requireSensitive();
  if (sensitive.taskStates[taskId]) {
    delete sensitive.taskStates[taskId];
    persistSensitive();
  }
}

export function resetConversionRetry(taskId: string): boolean {
  const sensitive = requireSensitive();
  const state = sensitive.taskStates[taskId];
  if (!state) return false;
  state.conversionAttempts = 0;
  state.conversionRetryAt = null;
  state.conversionLastError = null;
  state.updatedAt = new Date().toISOString();
  persistSensitive();
  console.log(`[config] Reset conversion retry for task ${taskId}`);
  return true;
}

export function resetAllConversionRetries(): number {
  if (!sensitiveCache) return 0;
  let count = 0;
  for (const state of Object.values(sensitiveCache.taskStates)) {
    if (state.conversionRetryAt || (state.conversionAttempts && state.conversionAttempts > 0)) {
      state.conversionAttempts = 0;
      state.conversionRetryAt = null;
      state.conversionLastError = null;
      state.updatedAt = new Date().toISOString();
      count++;
    }
  }
  if (count > 0) {
    persistSensitive();
    console.log(`[config] Reset conversion retries for ${count} tasks`);
  }
  return count;
}

// ─── Transfer Policy ───

export function getTransferPolicy(): TransferPolicy {
  return requireSensitive().transferPolicy;
}

export function setTransferPolicy(patch: Partial<TransferPolicy>): void {
  const sensitive = requireSensitive();
  sensitive.transferPolicy = { ...sensitive.transferPolicy, ...patch };
  persistSensitive();
}

// ─── Transfer Ledger ───

export function addTransferLedgerEntry(entry: TransferLedgerEntry): void {
  const sensitive = requireSensitive();
  sensitive.transferLedger.unshift(entry);
  sensitive.transferLedger = sensitive.transferLedger.slice(0, 500);
  persistSensitive();
}

export function getTransferLedger(): TransferLedgerEntry[] {
  return requireSensitive().transferLedger;
}

export function getSpentTodayUtcAtomic(args: { asset: string; network: string; dayUtc: string; decimals: number }): bigint {
  const sensitive = requireSensitive();
  const keyAsset = args.asset.toUpperCase();
  const keyNetwork = args.network.toUpperCase();
  let sum = 0n;
  for (const e of sensitive.transferLedger) {
    if (e.status !== 'confirmed') continue;
    if (e.dayUtc !== args.dayUtc) continue;
    if (e.asset.toUpperCase() !== keyAsset) continue;
    if (e.network.toUpperCase() !== keyNetwork) continue;
    if (e.amountAtomic && typeof e.amountAtomic === 'string') {
      try {
        sum += BigInt(e.amountAtomic);
        continue;
      } catch {
        // fall through
      }
    }
    const s = String(e.amount);
    const parts = s.split('.');
    const whole = parts[0] || '0';
    const frac = (parts[1] || '').slice(0, args.decimals).padEnd(args.decimals, '0');
    const combined = `${whole}${frac}`.replace(/^0+/, '') || '0';
    sum += BigInt(combined);
  }
  return sum;
}

export function getSpentTodayUtc(args: { asset: string; network: string; dayUtc: string }): number {
  const sensitive = requireSensitive();
  const keyAsset = args.asset.toUpperCase();
  const keyNetwork = args.network.toUpperCase();
  let sum = 0;
  for (const e of sensitive.transferLedger) {
    if (e.status !== 'confirmed') continue;
    if (e.dayUtc !== args.dayUtc) continue;
    if (e.asset.toUpperCase() !== keyAsset) continue;
    if (e.network.toUpperCase() !== keyNetwork) continue;
    const n = Number(e.amount);
    if (Number.isFinite(n)) sum += n;
  }
  return sum;
}

// ─── 2FA Status Flag (read by login UI before store is unlocked) ───

export function isTwoFactorEnabledFlag(): boolean {
  return configCache.twoFactorEnabledFlag ?? false;
}

export function syncTwoFactorEnabledFlag(enabled: boolean): void {
  if (configCache.twoFactorEnabledFlag !== enabled) {
    configCache.twoFactorEnabledFlag = enabled;
    writeConfig();
  }
}

export function isTotpSetupAcknowledged(): boolean {
  return configCache.totpSetupAcknowledged ?? false;
}

export function setTotpSetupAcknowledged(acked: boolean): void {
  configCache.totpSetupAcknowledged = acked;
  writeConfig();
}

export function getRequireTwoFactorForProviderChanges(): boolean {
  return configCache.requireTwoFactorForProviderChanges;
}

export function setRequireTwoFactorForProviderChanges(v: boolean): void {
  configCache.requireTwoFactorForProviderChanges = v;
  writeConfig();
}

// Trusted devices flag removed — Pillar 8: always enforced based on enclave device list.
// No configurable flag = no way for root to disable device trust.

// ─── Conversion Toggle ───

export function isConversionEnabled(providerId: string): boolean {
  // Fail-closed: missing key = disabled. The enclave's sealed-config check
  // (enclave/src/main.rs::handle_request_fiat_withdraw H2 interlock) defaults
  // to false when the provider isn't in the map, and refuses the withdraw.
  // Previously this function returned `map[id] !== false`, which evaluated
  // missing keys as `true` — UI showed "Auto-conversion ON" even though the
  // enclave's sealed allowlist had no entry for the provider, causing every
  // fiat-withdraw to fail with FIAT_WITHDRAW_CONVERSION_DISABLED. Now both
  // sides default to OFF, so the merchant has to explicitly toggle + cosign
  // to enable.
  const map = configCache.conversionEnabled || {};
  return map[providerId] === true;
}

export function setConversionEnabled(providerId: string, enabled: boolean): void {
  configCache.conversionEnabled = configCache.conversionEnabled || {};
  configCache.conversionEnabled[providerId] = enabled;
  writeConfig();
}

// ─── Setup Complete ───

// ─── Enclave snapshot persistence ───

export function getEnclaveSnapshot(): string | null {
  return configCache.enclaveSnapshot ?? null;
}

export function setEnclaveSnapshot(snapshot: string): void {
  configCache.enclaveSnapshot = snapshot;
  writeConfig();
  console.log('[config] Enclave snapshot saved');
}

export function clearEnclaveSnapshot(): void {
  configCache.enclaveSnapshot = null;
  writeConfig();
}

export function isSetupComplete(): boolean {
  // Setup is complete iff both of these are on disk:
  //   1. `apiKey` — RIFT server URL + auth token (written by setApiConfig
  //      during /setup-seed BEFORE the seed blob — see the "point of no
  //      return" ordering discipline in server.ts).
  //   2. `kmsSeedBlob` — the enclave has a KMS-encrypted seed to import.
  // The old fallback that treated `sensitive !== null` as a completion
  // signal was for pre-enclave local-vault mode and has been removed
  // with the Pillar 4 wipe. Sensitive-store presence alone is not a
  // valid "setup complete" signal anymore — a user who unlocked the
  // sensitive store (for config edits) but never stored a seed would
  // have returned true under the old logic, which is a false positive.
  if (!configCache.apiKey) return false;
  const blob = getKmsSeedBlob();
  return typeof blob === 'string' && blob.length > 0;
}

/**
 * Clear all local settings — used during wallet reset.
 * Wipes vault, exchange configs, task states, transfer ledger, 2FA, logs, activity history.
 */
export function clearAllSettings(): void {
  // Wipe sensitive data entirely — set blob to null so isSetupComplete() returns false
  sensitiveCache = null;
  sensitivePassword = null;
  activeDek = null;
  configCache.sensitive = null;
  configCache.sensitiveV2 = null;
  // Clear KMS seed blob (enclave mode)
  delete (configCache as unknown as Record<string, unknown>).kmsSeedBlob;
  // Reset plaintext config
  configCache.apiKey = '';
  configCache.logs = [];
  configCache.activityHistory = [];
  configCache.conversionEnabled = {};
  configCache.requireTwoFactorForProviderChanges = true;
  configCache.twoFactorEnabledFlag = false;
  configCache.totpSetupAcknowledged = false;
  configCache.enclaveSnapshot = null;
  console.log('[config] clearAllSettings: writing cleared config to disk...');
  writeConfig();
  // Verify: re-read file to confirm write
  try {
    const path = getConfigPath();
    const raw = readFileSync(path, 'utf8');
    const onDisk = JSON.parse(raw);
    if (onDisk.sensitive !== null) {
      console.error('[config] CRITICAL: writeConfig did not clear sensitive! Forcing direct write...');
      onDisk.sensitive = null;
      delete onDisk.kmsSeedBlob;
      onDisk.enclaveSnapshot = null;
      onDisk.logs = [];
      onDisk.activityHistory = [];
      onDisk.conversionEnabled = {};
      const tmpPath = path + '.reset-force.tmp';
      writeFileSync(tmpPath, JSON.stringify(onDisk, null, 2), { mode: 0o600 });
      renameSync(tmpPath, path);
      console.log('[config] Forced clear to disk');
    } else {
      console.log('[config] clearAllSettings: verified on disk — sensitive is null');
    }
  } catch (err) {
    console.error('[config] clearAllSettings verify failed:', err);
  }
}
