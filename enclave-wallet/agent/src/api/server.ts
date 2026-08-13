import crypto from 'crypto';
import { spawn } from 'child_process';
import { readFileSync, writeFileSync, unlinkSync, statSync } from 'fs';
import { join, dirname } from 'path';
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { validateSeedPhrase, generateSeedPhrase } from '../wallet/mnemonic';
import { RiftApiClient } from '../agent/api-client';
import type { AgentStatus, ExchangeQuotePublish } from '../agent/api-client';
import { fetchAndSubmitLogs } from '../agent/log-fetcher';
import { TaskPoller, PollerCallbacks } from '../agent/poller';
import { getGasWalletStatus } from '../agent/gas-manager';
import { topUpAllPools } from '../agent/address-generator';
import { EnclaveSigner } from '../enclave/enclave-signer';
import { createKmsRelayHandler } from '../enclave/kms-relay';

// Pillar 4 hard startup guard — refuse to run unless enclave mode is set.
// The old `isEnclaveMode()` runtime helper is gone; the agent is the
// enclave path or it's nothing. If RIFT_ENCLAVE_MODE drifts in production,
// fail loud at boot rather than silently running a configuration the code
// no longer even has a branch for.
if (process.env.RIFT_ENCLAVE_MODE !== '1') {
  throw new Error(
    'FATAL: RIFT_ENCLAVE_MODE must be "1". The agent refuses to start — ' +
    'local-mode signing was removed with the Pillar 4 wipe and there is no ' +
    'non-enclave code path.',
  );
}
import {
  getApiConfig, setApiConfig,
  getRpcUrls, setRpcUrls,
  getVaspConfig, setVaspConfig,
  getExchangeConfig, setExchangeConfig, listExchangeConfigs,
  // getTwoFactorSecret, setTwoFactorSecret — removed (RIFT TOTP migration)
  getRequireTwoFactorForProviderChanges, setRequireTwoFactorForProviderChanges,
  // getTrustedDevicesEnabled removed — Pillar 8: always enforced, no flag to disable
  getTransferPolicy, setTransferPolicy, getSpentTodayUtc,
  getAutoLockMinutes, setAutoLockMinutes,
  addLog, getLogs, clearLogs,
  addActivityHistory, getActivityHistory,
  getTransferLedger,
  clearAllSettings,
  isSetupComplete,
  isConversionEnabled, setConversionEnabled,
  unlockSensitiveStore, lockSensitiveStore, isSensitiveUnlocked, verifySensitiveStorePasswordV2, isTwoFactorEnabledFlag, syncTwoFactorEnabledFlag, isTotpSetupAcknowledged, setTotpSetupAcknowledged,
  getOrCreateApiToken,
  getKmsKeyArn, getAwsRegion,
  getKmsSeedBlob, setKmsSeedBlob,
  getEnclaveSnapshot, setEnclaveSnapshot,
  getStoredXpubs, setStoredXpubs,
  getProviderAllowlistStatus, setProviderAllowlistStatus,
  getTaskState,
} from '../config/store';
import type { VaspConfig, LogEntry } from '../config/store';
import { INSTANCE_ID } from '../agent/runtime';
import { executeTask } from '../agent/executor';
import { listPendingRefunds, getPendingRefund, removePendingRefund, clearPendingRefunds } from '../agent/pending-refunds';
import { WhiteBitAgentClient } from '../vasp/whitebit-client';
import { CoinmaniaAgentClient, makeCoinmaniaSignRequest } from '../vasp/coinmania-client';
// otplib removed — TOTP verification now via enclave (RIFT TOTP migration)

// ─── In-memory state ───

let poller: TaskPoller | null = null;
let autoLockTimer: NodeJS.Timeout | null = null;
let presenceTimer: NodeJS.Timeout | null = null;
let deviceSyncTimer: NodeJS.Timeout | null = null;
let poolMaintenanceTimer: NodeJS.Timeout | null = null;
let lastPresenceStatus: AgentStatus | null = null;
/** Single-flight guard so two presence ticks never run log fetches concurrently. */
let logFetchInFlight = false;
/** Per-session sensitive auth: maps session token → expiry timestamp.
 * Each browser tab gets its own sensitive auth window. */
const sensitiveAuthByToken = new Map<string, number>();
let failedAttempts = 0;
let lockoutUntil = 0;
let enclaveSigner: EnclaveSigner | null = null;

/** Pillar 8: Cached TOTP setup data — survives /start retries, cleared on success */
let cachedTotpUri: string | undefined;
// Recovery codes removed — TOTP reprovision uses RIFT cosign + device + email OTP

/** Pillar 8: Agent state machine — SETUP → INERT → ACTIVE */
type AgentState = 'SETUP' | 'INERT' | 'ACTIVE';
let agentState: AgentState = 'SETUP';
function isActivated(): boolean { return agentState === 'ACTIVE'; }

/** Pending cosign payloads — stores full config for hash-commitment scheme */
const pendingCosignPayloads = new Map<string, { data: unknown; createdAt: number }>();

/** Lock to prevent concurrent cosign-apply on the same approvalId */
const cosignApplyInProgress = new Set<string>();

/** Pillar 8: Get email sending config — Resend key from RIFT, merchant email from enclave */
async function getEmailSendingConfig(): Promise<{ resendApiKey: string; fromAddress: string; merchantEmail: string } | null> {
  if (!enclaveSigner) return null;

  // Get merchant email from enclave (cosign-protected destination)
  const enclaveEmail = await enclaveSigner.getEmailConfig();
  const merchantEmail = enclaveEmail.merchantEmail;
  if (!merchantEmail) return null;

  // Resend API key from enclave only — no RIFT fallback
  const resendApiKey = enclaveEmail.resendApiKey;
  const fromAddress = enclaveEmail.fromAddress || 'noreply@defi-tracker.local';
  if (!resendApiKey) return null;
  return { resendApiKey, fromAddress, merchantEmail };
}

/** Get client IP from Caddy's X-Real-IP header (Pillar 8 — trusted device IP tracking) */
function getClientIp(req: FastifyRequest): string {
  return (req.headers['x-real-ip'] as string) || req.ip || 'unknown';
}

/** Geo-locate an IP address (city + country). Cached to avoid repeated lookups. */
const geoCache = new Map<string, string>();
async function geoLocateIp(ip: string): Promise<string> {
  if (!ip || ip === 'unknown' || ip === 'setup' || ip === '127.0.0.1') return '';
  const cached = geoCache.get(ip);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(`http://ip-api.com/json/${ip}?fields=status,city,regionName,country`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) { geoCache.set(ip, ''); return ''; }
    const data = await res.json() as { status: string; city?: string; regionName?: string; country?: string };
    if (data.status !== 'success') { geoCache.set(ip, ''); return ''; }
    const parts = [data.city, data.country].filter(Boolean);
    const location = parts.join(', ');
    geoCache.set(ip, location);
    return location;
  } catch { geoCache.set(ip, ''); return ''; }
}

/** Parse User-Agent into human-readable device info */
function parseDeviceInfo(ua: string): { browser: string; os: string; device: string; summary: string } {
  let browser = 'Unknown Browser';
  let os = 'Unknown OS';
  let device = 'Desktop';

  // OS detection
  if (/iPhone|iPad|iPod/.test(ua)) { os = /iPad/.test(ua) ? 'iPadOS' : 'iOS'; device = /iPad/.test(ua) ? 'Tablet' : 'Mobile'; }
  else if (/Android/.test(ua)) { os = 'Android'; device = /Mobile/.test(ua) ? 'Mobile' : 'Tablet'; }
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Mac OS X/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';

  // Browser detection (order matters — check specific before generic)
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/Brave/.test(ua)) browser = 'Brave';
  else if (/Chrome\//.test(ua) && !/Edg\//.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua) && !/Chrome/.test(ua)) browser = 'Safari';

  const summary = `${browser} on ${os} (${device})`;
  return { browser, os, device, summary };
}

// ─── Trusted Devices: Nonce Store (Pillar 8) ───
type DeviceChallengeAction = 'device-status' | 'auth' | 'password_reset' | 'totp_reprovision_request' | 'cosign_rotation_request' | 'cosign_rotation' | 'remove_beneficiary';

interface ChallengeNonce {
  nonce: string;
  pubkey: string;
  action: DeviceChallengeAction;
  expiresAt: number; // unix ms
  used: boolean;
}
const challengeNonces = new Map<string, ChallengeNonce>();
const MAX_NONCES = 1000;
const NONCE_TTL_MS = 60_000; // 60s
const MAX_NONCES_PER_PUBKEY = 3; // multi-tab support

// Cleanup expired nonces every 30s
setInterval(() => {
  const now = Date.now();
  for (const [key, nonce] of challengeNonces) {
    if (now > nonce.expiresAt || nonce.used) challengeNonces.delete(key);
  }
}, 30_000);

function issueNonce(pubkey: string, action: DeviceChallengeAction): { nonce: string; expiresAt: number } {
  // Enforce max store size
  if (challengeNonces.size >= MAX_NONCES) {
    // Evict oldest
    const oldest = challengeNonces.keys().next().value;
    if (oldest) challengeNonces.delete(oldest);
  }
  // Enforce per-pubkey limit
  let pubkeyCount = 0;
  for (const n of challengeNonces.values()) {
    if (n.pubkey === pubkey && !n.used) pubkeyCount++;
  }
  if (pubkeyCount >= MAX_NONCES_PER_PUBKEY) {
    // Evict oldest for this pubkey
    for (const [key, n] of challengeNonces) {
      if (n.pubkey === pubkey && !n.used) { challengeNonces.delete(key); break; }
    }
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + NONCE_TTL_MS;
  challengeNonces.set(nonce, { nonce, pubkey, action, expiresAt, used: false });
  return { nonce, expiresAt: Math.floor(expiresAt / 1000) }; // Return unix seconds to match canonical format
}

function consumeNonce(nonce: string, pubkey: string, action: DeviceChallengeAction): boolean {
  const entry = challengeNonces.get(nonce);
  if (!entry) return false;
  if (entry.used) return false;
  if (Date.now() > entry.expiresAt) { challengeNonces.delete(nonce); return false; }
  if (entry.pubkey !== pubkey) return false;
  if (entry.action !== action) return false;
  entry.used = true;
  return true;
}

/** Track which providers have completed deposit address registration (cosign #2) */
let providerAllowlistRegistered: Set<string> | null = null;
function getOrInitAllowlistStatus(): Set<string> {
  if (!providerAllowlistRegistered) {
    providerAllowlistRegistered = getProviderAllowlistStatus();
  }
  return providerAllowlistRegistered;
}

// Clean up stale pending cosign payloads every 10 minutes (1 hour TTL)
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, entry] of pendingCosignPayloads) {
    if (entry.createdAt < cutoff) {
      pendingCosignPayloads.delete(key);
      console.log(`[cosign] Cleaned up stale pending payload: ${key}`);
    }
  }
}, 10 * 60 * 1000);

/** Cached derived addresses — enclave addresses don't change, no need to re-derive every request */
let cachedEvmGasAddress: string | null = null;

let cachedTronGasAddress: string | null = null;

/** RIFT cosign config cache — avoids hitting /api/agent/cosign on every /status
 * poll. Invalidated every 60s; the rotation signal can be stale by up to that
 * window but rotation requires explicit user action, so no correctness risk. */
let cosignConfigCache: { publicKey: string | null; fetchedAt: number } | null = null;

// ─── UI Session Tokens (HMAC-signed, TTL-based) ───
// Two bounds:
//   1. UI_SESSION_TTL_MS — per-token expiry, slides forward on active usage
//      (a brief offline → online window shouldn't force a re-login).
//   2. UI_SESSION_MAX_AGE_MS — absolute cap from login. Even with continuous
//      activity/polling, the token cannot be refreshed past this hard limit.
//      Prevents "infinite session" where background polling keeps a stale
//      session alive indefinitely.
// Token format: {expiresAt}.{issuedAt}.{nonce}.{sig}
// issuedAt is carried across refreshes so the absolute cap is honored.
const UI_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes sliding
const UI_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours absolute maximum

function createSessionToken(signingSecret: string, issuedAt?: number): string {
  const issued = issuedAt ?? Date.now();
  const expiresAt = Date.now() + UI_SESSION_TTL_MS;
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = `${expiresAt}.${issued}.${nonce}`;
  const sig = crypto.createHmac('sha256', signingSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

// isSessionValid moved inside createServer() where signingSecret is in scope

function verifySessionToken(token: string, signingSecret: string): boolean {
  const lastDot = token.lastIndexOf('.');
  if (lastDot < 0) return false;
  const payload = token.substring(0, lastDot);
  const sig = token.substring(lastDot + 1);
  const expected = crypto.createHmac('sha256', signingSecret).update(payload).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return false;
  const parts = payload.split('.');
  if (parts.length !== 3) return false; // Reject legacy 2-part tokens
  const expiresAt = parseInt(parts[0], 10);
  const issuedAt = parseInt(parts[1], 10);
  if (isNaN(expiresAt) || isNaN(issuedAt)) return false;
  const now = Date.now();
  if (now >= expiresAt) return false;
  // Absolute session max — no infinite refresh
  if (now - issuedAt >= UI_SESSION_MAX_AGE_MS) return false;
  return true;
}

// ─── Helpers ───

function isSensitiveAuthValid(token?: string): boolean {
  if (!token) return false;
  const expiry = sensitiveAuthByToken.get(token);
  return !!expiry && Date.now() < expiry;
}

function grantSensitiveAuth(token: string): void {
  sensitiveAuthByToken.set(token, Date.now() + 5 * 60_000);
  // Prune expired entries to avoid unbounded growth
  const now = Date.now();
  for (const [k, v] of sensitiveAuthByToken) {
    if (now >= v) sensitiveAuthByToken.delete(k);
  }
}

function requireSensitiveAuthGate(req: FastifyRequest): { error: string; code: string } | null {
  const auth = req.headers.authorization;
  const token = auth?.startsWith('Bearer ') ? auth.substring(7) : undefined;
  if (isSensitiveAuthValid(token)) return null;
  return { error: 'Re-authentication required', code: 'SENSITIVE_AUTH_REQUIRED' };
}

function verifyPassword(password: string): boolean {
  // Enclave-only agent (local-mode vault removed): verify password by running
  // it through the sensitive-store v2 DEK path. No side effects on success.
  try {
    verifySensitiveStorePasswordV2(password);
    return true;
  } catch {
    return false;
  }
}

// verifyTotp removed — TOTP verification now via enclave (RIFT TOTP migration)

function getLockoutSeconds(): number {
  if (failedAttempts >= 20) return 900;
  if (failedAttempts >= 10) return 300;
  if (failedAttempts >= 5) return 30;
  return 0;
}

function lock(): void {
  poller?.stop();
  poller = null;
  // Pillar 8: do NOT disconnect the enclave — connection must be permanent.
  // lock() stops execution + clears auth but keeps the enclave available
  // for TOTP verification on next login and device checks.
  cachedEvmGasAddress = null;
  cachedTronGasAddress = null;
  sensitiveAuthByToken.clear();
  clearPendingRefunds(); // drop refund-authorization queue on lock; poller repopulates on unlock
  lockSensitiveStore();
  if (autoLockTimer) {
    clearTimeout(autoLockTimer);
    autoLockTimer = null;
  }
  // Transition to INERT — enclave stays connected, execution stopped
  if (agentState === 'ACTIVE') agentState = 'INERT';
}

function resetAutoLockTimer(): void {
  if (autoLockTimer) clearTimeout(autoLockTimer);
  autoLockTimer = null;
  const minutes = getAutoLockMinutes();
  if (minutes > 0) {
    const ms = minutes * 60 * 1000;
    console.log(`[agent] Auto-lock timer set: ${minutes} minutes (${(minutes / 60).toFixed(1)} hours)`);
    autoLockTimer = setTimeout(() => {
      // Double-check at fire time — user may have changed setting since timer was set
      const currentMinutes = getAutoLockMinutes();
      if (currentMinutes <= 0) {
        console.log('[agent] Auto-lock timer fired but setting is now disabled — ignoring');
        return;
      }
      lock();
      console.log(`[agent] Auto-locked after ${minutes} minutes of inactivity`);
    }, ms);
  } else {
    console.log('[agent] Auto-lock disabled');
  }
}

// withUnlockedHdNode / withUnlockedTronHdNode removed — local-mode HD
// derivation no longer exists in the agent. All signing and address
// derivation happens inside the enclave (see enclave/src/signer.rs).

// ─── Presence poller (heartbeat + Coinmania quotes) ───

export function startPresencePoller(): void {
  if (presenceTimer) return;

  const tick = async () => {
    try {
      const apiConfig = getApiConfig();
      if (!apiConfig.key) return;

      const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
      // claimLogs: this poller is the sole claimer of admin log-fetch requests.
      // Use the FRESH result for the log-fetch dispatch — never fall back to the
      // last status, or a failed poll would re-process an already-claimed request.
      const freshStatus = await apiClient.getStatus({ internal: true, claimLogs: true }).catch(() => null);
      if (freshStatus) lastPresenceStatus = freshStatus;

      // Sync RPC config (TronGrid API key, RPC URLs) from RIFT status
      if (freshStatus) {
        const rpc = (freshStatus as unknown as Record<string, unknown>).rpc as Record<string, string> | undefined;
        if (rpc?.TRONGRID_API_KEY && !process.env.TRONGRID_API_KEY) {
          process.env.TRONGRID_API_KEY = rpc.TRONGRID_API_KEY;
          console.log('[presence] TronGrid API key synced from RIFT');
        }

        // On-demand admin log fetch: the status (internal-only) carries a claimed
        // request. Run it out-of-band so it never blocks the heartbeat, and only
        // one at a time. The server's claim is atomic (getdel), so each request
        // reaches exactly one tick.
        const pending = freshStatus.pendingLogFetch;
        if (pending && !logFetchInFlight) {
          logFetchInFlight = true;
          void fetchAndSubmitLogs(apiClient, pending)
            .catch((e) => console.warn('[logs] fetch failed:', e))
            .finally(() => { logFetchInFlight = false; });
        }
      }

      // Build and publish quotes for all configured providers
      const allQuotes: ExchangeQuotePublish[] = [];

      // Skip exchange config reads when store is locked (no seed set up yet)
      const configs = isSensitiveUnlocked()
        ? listExchangeConfigs().filter(c => !!c.apiKey)
        : [];

      // Report provider capabilities to RIFT (detects config changes without restart)
      if (configs.length > 0) {
        const providers = configs.map(c => ({
          providerId: c.providerId,
          conversionEnabled: isConversionEnabled(c.providerId),
        }));
        await apiClient.reportVaspCapabilities({ providers }).catch(() => {});
      }

      for (const config of configs) {
        try {
          if (config.providerId === 'coinmania') {
            // Phase 2: when signing is enabled, even public endpoints (rates,
            // addresses) require a signature + a whitelisted IP. Sign via the
            // enclave; if it isn't connected this tick, skip Coinmania quotes
            // (next tick retries once the signer is available).
            if (config.signingEnabled && !enclaveSigner) continue;
            const coinmaniaClient = new CoinmaniaAgentClient({
              apiBaseUrl: config.apiBaseUrl,
              apiKey: config.apiKey!,
              ...(config.signingEnabled && enclaveSigner
                ? { signRequest: makeCoinmaniaSignRequest(enclaveSigner) }
                : {}),
            });
            const quotes = await buildCoinmaniaQuotes(coinmaniaClient);
            allQuotes.push(...quotes);
          }
          // Other providers (e.g. WhiteBIT) use public ticker endpoints — add here when needed
        } catch {
          // Per-provider failure is non-fatal
        }
      }

      if (allQuotes.length > 0) {
        await apiClient.publishQuotes(allQuotes).catch(() => {});
      }
    } catch (err) {
      console.warn('[presence] tick failed:', err);
    }
  };

  tick().catch(() => {});
  presenceTimer = setInterval(() => { tick().catch(() => {}); }, 10_000);

  // Pillar 8: Periodic device sync to RIFT (every 60s while running)
  // Catches devices added via /device-verify that the one-shot mirror missed
  if (deviceSyncTimer) { clearInterval(deviceSyncTimer); deviceSyncTimer = null; }
  const syncDevices = async () => {
    try {
      if (!enclaveSigner) return;
      const apiCfg = getApiConfig();
      if (!apiCfg.key || !apiCfg.url) return;
      const devices = await enclaveSigner.listTrustedDevices();
      if (devices.length === 0) return;
      for (const d of devices) {
        const location = d.ip ? await geoLocateIp(d.ip) : '';
        await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
          body: JSON.stringify({ action: 'add', pubkey: d.pubkey, label: d.label, ip: d.ip, location }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
    } catch { /* non-fatal */ }
  };
  deviceSyncTimer = setInterval(() => { syncDevices().catch(() => {}); }, 60_000);

  // Address pool maintenance: re-register missing networks + refill pools (every 5 min)
  // Ensures the DeFi Tracker stays operational 24/7 without manual intervention
  if (poolMaintenanceTimer) { clearInterval(poolMaintenanceTimer); poolMaintenanceTimer = null; }
  poolMaintenanceTimer = setInterval(async () => {
    try {
      if (!enclaveSigner || agentState !== 'ACTIVE') return;
      const apiCfg = getApiConfig();
      if (!apiCfg.key || !apiCfg.url) return;
      const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);

      // Check for unregistered networks and register if needed
      const status = await apiClient.getStatus();
      const wallets = (status as unknown as Record<string, unknown>).wallets as Record<string, { registered: boolean }> | undefined;
      const stored = getStoredXpubs();
      if (wallets && stored.evmXpub) {
        for (const net of ['ETHEREUM'] as const) { // Polygon auto-created by RIFT on ETHEREUM registration
          if (!wallets[net]?.registered) {
            try {
              const challenge = await apiClient.getRegistrationChallenge(net);
              const binding = await enclaveSigner.signXpubBinding(stored.evmXpub, net, INSTANCE_ID, challenge.nonce);
              await apiClient.registerWallet(stored.evmXpub, net, {
                bindingSignature: binding.bindingSignature,
                attestationDocument: binding.attestationDocument,
                nonce: challenge.nonce,
              });
              console.log(`[pool-maintenance] Registered missing ${net} xpub`);
            } catch { /* non-fatal */ }
          }
        }
        if (stored.tronXpub && !wallets['TRON']?.registered) {
          try {
            const challenge = await apiClient.getRegistrationChallenge('TRON');
            const binding = await enclaveSigner.signXpubBinding(stored.tronXpub, 'TRON', INSTANCE_ID, challenge.nonce);
            await apiClient.registerWallet(stored.tronXpub, 'TRON', {
              bindingSignature: binding.bindingSignature,
              attestationDocument: binding.attestationDocument,
              nonce: challenge.nonce,
            });
            console.log('[pool-maintenance] Registered missing TRON xpub');
          } catch { /* non-fatal */ }
        }
      }

      // Top up address pools
      await topUpAllPools(apiClient, { signer: enclaveSigner });
    } catch { /* non-fatal */ }
  }, 5 * 60_000); // Every 5 minutes

}

async function buildCoinmaniaQuotes(client: CoinmaniaAgentClient): Promise<ExchangeQuotePublish[]> {
  const targetMap: Record<'GEL' | 'USD' | 'EUR', string> = {
    GEL: 'NGEL',
    USD: 'NUSDTRC20',
    EUR: 'NEURTRC20',
  };

  // Asset-ID candidates per network (2026 USDT merge: unified 'USDT' first,
  // legacy per-network IDs as fallback). getRates() serves every lookup from
  // one cached full-list fetch, so trying candidates costs no extra HTTP.
  const pairs: Array<{ cryptoAsset: ExchangeQuotePublish['cryptoAsset']; network: ExchangeQuotePublish['network']; baseAssetIds: string[] }> = [
    { cryptoAsset: 'ETH', network: 'ETHEREUM', baseAssetIds: ['ETH'] },
    { cryptoAsset: 'USDT', network: 'ETHEREUM', baseAssetIds: CoinmaniaAgentClient.tradingAssetIdCandidates('USDT', 'ETHEREUM') },
    { cryptoAsset: 'USDC', network: 'ETHEREUM', baseAssetIds: CoinmaniaAgentClient.tradingAssetIdCandidates('USDC', 'ETHEREUM') },
    { cryptoAsset: 'MATIC', network: 'POLYGON', baseAssetIds: ['MATIC'] },
    { cryptoAsset: 'USDT', network: 'POLYGON', baseAssetIds: CoinmaniaAgentClient.tradingAssetIdCandidates('USDT', 'POLYGON') },
    { cryptoAsset: 'USDT', network: 'TRON', baseAssetIds: CoinmaniaAgentClient.tradingAssetIdCandidates('USDT', 'TRON') },
    { cryptoAsset: 'USDC', network: 'TRON', baseAssetIds: CoinmaniaAgentClient.tradingAssetIdCandidates('USDC', 'TRON') },
    { cryptoAsset: 'TRX', network: 'TRON', baseAssetIds: ['TRX'] },
  ];

  const out: ExchangeQuotePublish[] = [];

  for (const fiatCurrency of Object.keys(targetMap) as Array<keyof typeof targetMap>) {
    const targetAsset = targetMap[fiatCurrency];
    for (const p of pairs) {
      let r: Awaited<ReturnType<typeof client.getRates>>[number] | undefined;
      for (const baseAssetId of p.baseAssetIds) {
        const rates = await client.getRates(baseAssetId, targetAsset);
        if (rates.length > 0) { r = rates[0]; break; }
      }
      if (!r) continue;

      out.push({
        providerName: 'coinmania',
        cryptoAsset: p.cryptoAsset,
        network: p.network,
        fiatCurrency,
        targetAsset,
        bid: Number(r.bid),
        ask: Number(r.ask),
        rawPrice: typeof r.rawPrice === 'number' ? r.rawPrice : undefined,
        expiresAt: new Date(r.expiresAt).toISOString(),
      });
    }
  }

  return out;
}

// ─── Cleanup ───

export function cleanupAllTimers(): void {
  poller?.stop();
  poller = null;
  if (enclaveSigner) {
    enclaveSigner.disconnect();
    enclaveSigner = null;
  }
  sensitiveAuthByToken.clear();
  if (autoLockTimer) {
    clearTimeout(autoLockTimer);
    autoLockTimer = null;
  }
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
  if (deviceSyncTimer) {
    clearInterval(deviceSyncTimer);
    deviceSyncTimer = null;
  }
  if (poolMaintenanceTimer) {
    clearInterval(poolMaintenanceTimer);
    poolMaintenanceTimer = null;
  }
}

// ─── Fastify server ───

export async function createServer(opts: { socketPath?: string; port?: number }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  // Session signing secret: random per process start. NOT the persisted API token.
  // Root can read files on disk but cannot read this from agent process memory (without /proc/pid/mem).
  // All sessions invalidate on agent restart — this is intentional (forces re-login).
  // Mutable: rotated on device revocation to invalidate all sessions (forces re-login on all devices).
  let signingSecret = crypto.randomBytes(32).toString('hex');

  /** Rotate the signing secret — invalidates ALL active sessions. */
  function invalidateAllSessions() {
    signingSecret = crypto.randomBytes(32).toString('hex');
    sensitiveAuthByToken.clear();
    console.log('[auth] All sessions invalidated (signing secret rotated)');
  }

  /** Check if a bearer token is a valid (non-expired) session. */
  function isSessionValid(token: string | undefined): boolean {
    return !!token && verifySessionToken(token, signingSecret);
  }

  // Bearer token auth (HMAC-signed session tokens with TTL)
  // Unauthenticated endpoints: health (liveness), status (setup/lock state), auth (login)
  // Public paths: no Bearer token required. Needed before the user has a token.
  // /setup-seed and /generate-seed are public but guarded: setup-seed requires one-time setup token.
  const PUBLIC_PATHS = ['/health', '/status', '/auth', '/auth/challenge', '/device-status', '/device-verify', '/generate-seed', '/setup-seed', '/update-status', '/reset-password', '/request-totp-reprovision', '/reprovision-totp', '/confirm-totp-reprovision'];
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (PUBLIC_PATHS.includes(req.url.split('?')[0])) return;

    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
      reply.code(401).send({ error: 'Unauthorized' });
      return;
    }
    const token = auth.substring(7);
    if (!verifySessionToken(token, signingSecret)) {
      reply.code(401).send({ error: 'Session expired — please log in again' });
      return;
    }

    // Server-side gate: block all authenticated operations if 2FA was never set up.
    // Prevents dashboard access without 2FA even if client-side guard is bypassed.
    // Allow the endpoints the UI needs to drive a user through 2FA setup even
    // when the flag is still false — /start (generates the TOTP URI),
    // /security-status + /agent-status (UI reads current state),
    // /totp-setup (UI recovers the cached URI if the browser state was lost
    // after /start but before the user scanned), and /acknowledge-totp-setup
    // (completes the setup). Without /totp-setup in this list the user could
    // end up locked out of their own setup: /start has run, the URI is cached
    // but unreachable, and every recovery endpoint 403s with 2FA_REQUIRED.
    const SETUP_2FA_ALLOWED = ['/start', '/security-status', '/agent-status', '/totp-setup', '/acknowledge-totp-setup'];
    if (!SETUP_2FA_ALLOWED.includes(req.url.split('?')[0]) && !isTotpSetupAcknowledged()) {
      reply.code(403).send({ error: '2FA setup required before accessing the dashboard', code: '2FA_REQUIRED' });
      return;
    }

    // Sliding session: if past halfway through TTL, issue a refreshed token.
    // Client picks up X-Refreshed-Token header and updates its stored token.
    // Refresh is gated on the absolute session max — once exceeded, refuse to
    // extend and let the token expire naturally (forces re-login).
    const lastDot = token.lastIndexOf('.');
    if (lastDot > 0) {
      const parts = token.substring(0, lastDot).split('.');
      if (parts.length === 3) {
        const expiresAt = parseInt(parts[0], 10);
        const issuedAt = parseInt(parts[1], 10);
        const now = Date.now();
        const remaining = expiresAt - now;
        const sessionAge = now - issuedAt;
        if (remaining < UI_SESSION_TTL_MS / 2 && sessionAge < UI_SESSION_MAX_AGE_MS) {
          reply.header('X-Refreshed-Token', createSessionToken(signingSecret, issuedAt));
        }
      }
    }
  });

  // ===== Auth (web UI login — returns Bearer token after password verification) =====

  // Clean stale setup lock on startup (agent may have crashed mid-setup)
  try {
    const { unlinkSync, existsSync } = await import('fs');
    const staleLock = `${process.env.HOME}/.rift-agent/setup-token.lock`;
    if (existsSync(staleLock)) { unlinkSync(staleLock); console.log('[startup] Cleaned stale setup lock'); }
  } catch { /* ignore */ }

  app.get('/health', async () => ({ ok: true }));

  // ─── Trusted Devices endpoints (Pillar 8) ───

  app.post('/auth/challenge', async (req) => {
    const { pubkey, action } = req.body as { pubkey?: string; action?: string };
    if (!pubkey || typeof pubkey !== 'string' || pubkey.length !== 64) {
      return { error: 'pubkey must be 64-char hex Ed25519 public key' };
    }
    const validActions: DeviceChallengeAction[] = ['device-status', 'auth', 'password_reset', 'totp_reprovision_request', 'cosign_rotation_request', 'cosign_rotation', 'remove_beneficiary'];
    if (!action || !validActions.includes(action as DeviceChallengeAction)) {
      return { error: `action must be one of: ${validActions.join(', ')}` };
    }
    return issueNonce(pubkey, action as DeviceChallengeAction);
  });

  app.post('/device-status', async (req) => {
    const { pubkey, nonce, expiresAt, signature } = req.body as {
      pubkey?: string; nonce?: string; expiresAt?: number; signature?: string;
    };
    if (!pubkey || !nonce || !expiresAt || !signature) {
      return { error: 'Missing required fields: pubkey, nonce, expiresAt, signature' };
    }
    // Consume nonce (one-time, action-bound)
    if (!consumeNonce(nonce, pubkey, 'device-status')) {
      return { error: 'Invalid or expired challenge nonce' };
    }

    // Check device against enclave trusted list
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    try {
      const result = await enclaveSigner.checkTrustedDevice(pubkey, nonce, expiresAt, signature);
      if (result.trusted) {
        return { status: 'APPROVED' };
      }
      // Unknown device — DON'T auto-send email (prevents spam from bots/scanners).
      // User must explicitly click "Send verification code" which calls /device-request-otp.
      return { status: 'UNKNOWN', message: 'Device not recognized. Request a verification code to continue.' };
    } catch (err) {
      return { error: 'Device check failed', code: 'ENCLAVE_ERROR' };
    }
  });

  // Rate limit: max 5 OTP requests per IP per hour (matches enclave's 5/hour per merchant)
  const otpRequestAttempts = new Map<string, { count: number; resetAt: number }>();

  app.post('/device-request-otp', async (req) => {
    const { pubkey } = req.body as { pubkey?: string };
    if (!pubkey || pubkey.length !== 64) {
      return { error: 'pubkey must be 64-char hex' };
    }
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    // IP-based rate limit — prevents spam from different browsers/pubkeys
    const ip = getClientIp(req);
    const now = Date.now();
    const ipEntry = otpRequestAttempts.get(ip);
    if (ipEntry && now < ipEntry.resetAt && ipEntry.count >= 5) {
      return { error: 'Too many verification requests. Try again later.', code: 'RATE_LIMITED' };
    }
    if (!ipEntry || now >= ipEntry.resetAt) {
      otpRequestAttempts.set(ip, { count: 1, resetAt: now + 60 * 60 * 1000 });
    } else {
      ipEntry.count++;
    }

    const clientIp = ip;
    const deviceInfo = parseDeviceInfo(req.headers['user-agent'] || '');
    const geoLocation = await geoLocateIp(clientIp);
    console.log(`[device] OTP requested: pubkey=${pubkey.slice(0, 16)}..., ${deviceInfo.summary}, ip=${clientIp}${geoLocation ? ` (${geoLocation})` : ''}`);

    try {
      const otpResult = await enclaveSigner.generateEmailOtp('device_verify', pubkey);
      const sendConfig = await getEmailSendingConfig();
      if (sendConfig) {
        try {
          const { Resend } = await import('resend');
          const resend = new Resend(sendConfig.resendApiKey);
          const timestamp = new Date().toLocaleString('en-US', { timeZone: 'Asia/Tbilisi', dateStyle: 'medium', timeStyle: 'short' });
          const deviceIcon = deviceInfo.device === 'Mobile' ? '📱' : deviceInfo.device === 'Tablet' ? '📱' : '💻';
          await resend.emails.send({
            from: sendConfig.fromAddress,
            to: sendConfig.merchantEmail,
            subject: `DeFi Tracker — New ${deviceInfo.device} Login (${deviceInfo.browser}, ${deviceInfo.os})`,
            html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:40px 16px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06)">
  <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e3a5f 100%);padding:32px 40px;text-align:center">
    <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.6);letter-spacing:1.5px;text-transform:uppercase">Security Alert</p>
    <h1 style="margin:8px 0 0;font-size:22px;color:#ffffff;font-weight:600">New Device Login Attempt</h1>
  </td></tr>
  <tr><td style="padding:32px 40px">
    <p style="margin:0 0 24px;color:#374151;font-size:15px;line-height:1.6">
      A new device is requesting access to your DeFi Tracker. If this was you, enter the verification code below.
    </p>
    <div style="background:#f0f4ff;border:2px solid #d4deff;border-radius:12px;padding:28px;text-align:center;margin:0 0 28px">
      <p style="margin:0 0 6px;color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:1px">Verification Code</p>
      <div style="font-size:36px;letter-spacing:8px;font-weight:700;color:#111827;font-family:'Courier New',monospace">${otpResult.otp}</div>
      <p style="margin:8px 0 0;color:#9ca3af;font-size:12px">Expires in 5 minutes</p>
    </div>
    <div style="background:#f9fafb;border-radius:10px;padding:20px;margin:0 0 24px">
      <p style="margin:0 0 12px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;font-weight:600">Device Details</p>
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px;width:100px">${deviceIcon} Device</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${deviceInfo.summary}</td></tr>
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">🌐 IP</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500;font-family:'Courier New',monospace">${clientIp}</td></tr>${geoLocation ? `
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">📍 Location</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${geoLocation}</td></tr>` : ''}
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">🕐 Time</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${timestamp}</td></tr>
      </table>
    </div>
    <div style="border-left:3px solid #f59e0b;padding:12px 16px;background:#fffbeb;border-radius:0 8px 8px 0;margin:0 0 20px">
      <p style="margin:0;color:#92400e;font-size:13px;line-height:1.5">
        <strong>Not you?</strong> Do not share this code. Log into your DeFi Tracker and revoke the device from the Devices page.
      </p>
    </div>
  </td></tr>
  <tr><td style="padding:20px 40px 28px;border-top:1px solid #f0f0f0;text-align:center">
    <p style="margin:0;color:#b0b0b0;font-size:11px">RIFT DeFi Tracker — Secure Wallet Management</p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`,
          });
          console.log(`[device] Email OTP sent to ${sendConfig.merchantEmail}`);
        } catch (emailErr) {
          console.error('[device] Failed to send email OTP:', emailErr instanceof Error ? emailErr.message : emailErr);
          return { error: 'Failed to send verification email. Check email configuration.', code: 'EMAIL_SEND_FAILED' };
        }
      } else {
        console.warn('[device] Email not configured — cannot send OTP.');
        return { error: 'Email not configured. Set notification email in Settings.', code: 'EMAIL_NOT_CONFIGURED' };
      }
      return { success: true, message: 'Verification code sent to your registered email' };
    } catch (otpErr) {
      const msg = otpErr instanceof Error ? otpErr.message : String(otpErr);
      if (msg.includes('RATE_LIMITED')) {
        return { error: 'Too many verification requests. Try again later.', code: 'RATE_LIMITED' };
      }
      return { error: 'Failed to generate verification code', code: 'OTP_ERROR' };
    }
  });

  // Rate limit: max 5 OTP verify attempts per pubkey AND per IP per 5 minutes
  const deviceVerifyByPubkey = new Map<string, { count: number; resetAt: number }>();
  const deviceVerifyByIp = new Map<string, { count: number; resetAt: number }>();

  app.post('/device-verify', async (req) => {
    const { pubkey, emailOtp } = req.body as { pubkey?: string; emailOtp?: string };
    if (!pubkey || !emailOtp) {
      return { error: 'Missing required fields: pubkey, emailOtp' };
    }

    const now = Date.now();
    // Per-pubkey rate limit
    const pkEntry = deviceVerifyByPubkey.get(pubkey);
    if (pkEntry && now < pkEntry.resetAt && pkEntry.count >= 5) {
      return { error: 'Too many verification attempts. Try again in a few minutes.', code: 'RATE_LIMITED' };
    }
    // Per-IP rate limit (prevents trying different pubkeys from same IP)
    const ip = getClientIp(req);
    const ipEntry = deviceVerifyByIp.get(ip);
    if (ipEntry && now < ipEntry.resetAt && ipEntry.count >= 10) {
      return { error: 'Too many verification attempts from this address. Try again later.', code: 'RATE_LIMITED' };
    }
    // Increment both
    if (!pkEntry || now >= pkEntry.resetAt) {
      deviceVerifyByPubkey.set(pubkey, { count: 1, resetAt: now + 5 * 60 * 1000 });
    } else { pkEntry.count++; }
    if (!ipEntry || now >= ipEntry.resetAt) {
      deviceVerifyByIp.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
    } else { ipEntry.count++; }

    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    try {
      const deviceInfo = parseDeviceInfo(req.headers['user-agent'] || '');
      const label = deviceInfo.summary; // e.g. "Chrome on Windows (Desktop)"
      const clientIp = getClientIp(req);
      const location = await geoLocateIp(clientIp);
      await enclaveSigner.verifyEmailOtpAndTrustDevice(pubkey, emailOtp, label, clientIp);
      // Save snapshot so device persists across restarts
      try {
        const snap = await enclaveSigner.getSnapshot();
        setEnclaveSnapshot(snap.data);
      } catch { /* non-fatal */ }
      // Mirror new device to RIFT immediately (with geo location)
      try {
        const apiCfg = getApiConfig();
        if (apiCfg.key && apiCfg.url) {
          await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
            body: JSON.stringify({ action: 'add', pubkey, label, ip: clientIp, location }),
            signal: AbortSignal.timeout(10_000),
          });
          console.log(`[device] New device mirrored to RIFT: ${pubkey.slice(0, 16)}...${location ? ` (${location})` : ''}`);
        }
      } catch { /* non-fatal — RIFT mirror is monitoring only */ }
      console.log(`[device] Device verified and trusted: ${label}, ip=${clientIp}${location ? `, ${location}` : ''}`);
      return { status: 'APPROVED' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('INVALID_OTP')) {
        return { error: 'Invalid or expired verification code' };
      }
      return { error: 'Device verification failed' };
    }
  });

  app.post('/auth', async (req) => {
    const { password, code, devicePubkey, deviceNonce, deviceExpiresAt, deviceSignature } = req.body as {
      password: string; code?: string;
      devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
    };
    if (!password) return { error: 'Password required' };

    // Share lockout state with /unlock — prevents brute force on both endpoints
    const now = Date.now();
    if (now < lockoutUntil) {
      const remainingSeconds = Math.ceil((lockoutUntil - now) / 1000);
      return { error: `Too many failed attempts. Try again in ${remainingSeconds}s.` };
    }

    const wasUnlocked = isSensitiveUnlocked();

    if (!verifyPassword(password)) {
      failedAttempts++;
      const lockoutDuration = getLockoutSeconds();
      if (lockoutDuration > 0) {
        lockoutUntil = Date.now() + lockoutDuration * 1000;
        return { error: `Incorrect password. Too many failed attempts. Try again in ${lockoutDuration}s.` };
      }
      return { error: 'Incorrect password' };
    }

    // Pillar 8: TOTP verification FIRST — before device check.
    // This means email OTP can only be triggered after proving password + TOTP.
    // No unauthenticated email spam possible.
    if (!enclaveSigner) {
      if (!wasUnlocked) lockSensitiveStore();
      return { error: 'Enclave not connected — cannot log in', code: 'ENCLAVE_REQUIRED' };
    }

    let enclaveTotpConfigured = false;
    try {
      const enclSt = await enclaveSigner.getStatus();
      enclaveTotpConfigured = enclSt.totpConfigured;
    } catch {
      if (!wasUnlocked) lockSensitiveStore();
      return { error: 'Cannot verify enclave status — try again', code: 'ENCLAVE_ERROR' };
    }

    if (enclaveTotpConfigured) {
      if (!code) {
        if (!wasUnlocked) lockSensitiveStore();
        return { error: '2FA code required', code: 'TWO_FACTOR_REQUIRED' };
      }
      const totpResult = await enclaveSigner.verifyTotp(code, 'login');
      if (!totpResult.valid) {
        if (!wasUnlocked) lockSensitiveStore();
        return { error: 'Invalid 2FA code' };
      }
    } else {
      console.log('[auth] Enclave connected but TOTP not configured — setup phase login');
    }

    // Pillar 8: Trusted device gate — checked AFTER password + TOTP.
    // This prevents unauthenticated email spam: only a user who proves
    // they know the password AND TOTP can trigger device verification email.
    let hasTrustedDevices = false;
    try {
      const devices = await enclaveSigner.listTrustedDevices();
      hasTrustedDevices = devices.length > 0;
    } catch {
      if (!wasUnlocked) lockSensitiveStore();
      return { error: 'Cannot verify device trust — try again', code: 'ENCLAVE_ERROR' };
    }

    if (hasTrustedDevices) {
      if (!devicePubkey || !deviceNonce || !deviceExpiresAt || !deviceSignature) {
        // No device signature provided — check if device is known and send OTP if unknown
        if (!wasUnlocked) lockSensitiveStore();
        return { error: 'Trusted device verification required', code: 'DEVICE_NOT_TRUSTED' };
      }
      // Consume the auth nonce
      if (!consumeNonce(deviceNonce, devicePubkey, 'auth')) {
        if (!wasUnlocked) lockSensitiveStore();
        return { error: 'Invalid or expired device challenge', code: 'DEVICE_NOT_TRUSTED' };
      }
      try {
        const deviceResult = await enclaveSigner.checkTrustedDevice(devicePubkey, deviceNonce, deviceExpiresAt, deviceSignature);
        if (!deviceResult.trusted) {
          // Device is unknown — password + TOTP are correct, so send OTP email now.
          // This is safe: only authenticated users reach this point.
          if (!wasUnlocked) lockSensitiveStore();
          try {
            const otpResult = await enclaveSigner.generateEmailOtp('device_verify', devicePubkey);
            const sendConfig = await getEmailSendingConfig();
            if (sendConfig) {
              const deviceInfo = parseDeviceInfo(req.headers['user-agent'] || '');
              const clientIp = getClientIp(req);
              const geoLocation = await geoLocateIp(clientIp);
              const timestamp = new Date().toLocaleString('en-US', { timeZone: 'Asia/Tbilisi', dateStyle: 'medium', timeStyle: 'short' });
              const deviceIcon = deviceInfo.device === 'Mobile' ? '📱' : deviceInfo.device === 'Tablet' ? '📱' : '💻';
              try {
                const { Resend } = await import('resend');
                const resend = new Resend(sendConfig.resendApiKey);
                await resend.emails.send({
                  from: sendConfig.fromAddress,
                  to: sendConfig.merchantEmail,
                  subject: `DeFi Tracker — New ${deviceInfo.device} Login (${deviceInfo.browser}, ${deviceInfo.os})`,
                  html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:40px 16px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06)">
  <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e3a5f 100%);padding:32px 40px;text-align:center">
    <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.6);letter-spacing:1.5px;text-transform:uppercase">Security Alert</p>
    <h1 style="margin:8px 0 0;font-size:22px;color:#ffffff;font-weight:600">New Device Login Attempt</h1>
  </td></tr>
  <tr><td style="padding:32px 40px">
    <p style="margin:0 0 24px;color:#374151;font-size:15px;line-height:1.6">
      A new device is requesting access to your DeFi Tracker. If this was you, enter the verification code below.
    </p>
    <div style="background:#f0f4ff;border:2px solid #d4deff;border-radius:12px;padding:28px;text-align:center;margin:0 0 28px">
      <p style="margin:0 0 6px;color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:1px">Verification Code</p>
      <div style="font-size:36px;letter-spacing:8px;font-weight:700;color:#111827;font-family:'Courier New',monospace">${otpResult.otp}</div>
      <p style="margin:8px 0 0;color:#9ca3af;font-size:12px">Expires in 5 minutes</p>
    </div>
    <div style="background:#f9fafb;border-radius:10px;padding:20px;margin:0 0 24px">
      <p style="margin:0 0 12px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;font-weight:600">Device Details</p>
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px;width:100px">${deviceIcon} Device</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${deviceInfo.summary}</td></tr>
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">🌐 IP</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500;font-family:'Courier New',monospace">${clientIp}</td></tr>${geoLocation ? `
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">📍 Location</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${geoLocation}</td></tr>` : ''}
        <tr><td style="padding:6px 0;color:#9ca3af;font-size:14px">🕐 Time</td><td style="padding:6px 0;color:#111827;font-size:14px;font-weight:500">${timestamp}</td></tr>
      </table>
    </div>
    <div style="border-left:3px solid #f59e0b;padding:12px 16px;background:#fffbeb;border-radius:0 8px 8px 0;margin:0 0 20px">
      <p style="margin:0;color:#92400e;font-size:13px;line-height:1.5">
        <strong>Not you?</strong> Do not share this code. Log into your DeFi Tracker and revoke the device from the Devices page.
      </p>
    </div>
  </td></tr>
  <tr><td style="padding:20px 40px 28px;border-top:1px solid #f0f0f0;text-align:center">
    <p style="margin:0;color:#b0b0b0;font-size:11px">RIFT DeFi Tracker — Secure Wallet Management</p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`,
                });
                console.log(`[device] OTP email sent after auth (password+TOTP verified): ${devicePubkey.slice(0, 16)}...`);
              } catch (emailErr) {
                console.error('[device] Email send failed:', emailErr instanceof Error ? emailErr.message : emailErr);
                return { error: 'Failed to send verification email', code: 'EMAIL_SEND_FAILED' };
              }
            } else {
              return { error: 'Email not configured', code: 'EMAIL_NOT_CONFIGURED' };
            }
          } catch (otpErr) {
            const msg = otpErr instanceof Error ? otpErr.message : String(otpErr);
            if (msg.includes('RATE_LIMITED')) return { error: 'Too many verification emails. Try again later.', code: 'RATE_LIMITED' };
            return { error: 'Failed to send verification code', code: 'OTP_ERROR' };
          }
          return { error: 'Verification code sent to your email. Check your inbox.', code: 'DEVICE_VERIFICATION_REQUIRED' };
        }
      } catch {
        if (!wasUnlocked) lockSensitiveStore();
        return { error: 'Device verification failed', code: 'DEVICE_NOT_TRUSTED' };
      }
    }

    if (!wasUnlocked) lockSensitiveStore();

    failedAttempts = 0;
    lockoutUntil = 0;
    return {
      token: createSessionToken(signingSecret),
      twoFactorVerified: enclaveTotpConfigured,
      warning: !enclaveTotpConfigured ? 'Logged in without 2FA — start the agent to enable enclave TOTP protection.' : undefined,
    };
  });

  app.get('/status', async () => {
    let twoFactorEnabled = false;
    let enclavePinnedCosignPubkey: string | null = null;
    try {
      // Check enclave TOTP status if connected, sync local flag for disconnected fallback
      if (enclaveSigner) {
        const enclaveStatus = await enclaveSigner.getStatus();
        twoFactorEnabled = enclaveStatus.totpConfigured;
        enclavePinnedCosignPubkey = enclaveStatus.riftCosignPubkey;
        syncTwoFactorEnabledFlag(twoFactorEnabled);
      } else {
        twoFactorEnabled = isTwoFactorEnabledFlag();
      }
      // Defense-in-depth: if setup was acknowledged (user verified TOTP code),
      // TOTP definitely exists — require it even if the flag was lost/desynced.
      if (!twoFactorEnabled && isTotpSetupAcknowledged()) {
        twoFactorEnabled = true;
      }
    } catch { /* locked or no sensitive data */ }
    // twoFactorEnforceable: true when 2FA can be verified (enclave TOTP OR RIFT server)
    // The login UI should show the 2FA field when this is true
    const twoFactorEnforceable = twoFactorEnabled; // RIFT can always verify if 2FA is enabled

    // Cosign rotation detection: only needed when RIFT has a cosign pubkey that
    // differs from the one pinned in the enclave. Cached for 60s — the browser
    // polls /status every 10s and CosignRotation.tsx every 60s, and a stale
    // rotation signal by up to a minute is acceptable since rotation requires
    // explicit user action anyway. Cache invalidates on pubkey mismatch so a
    // fresh rotation is picked up promptly once it happens.
    let cosignRotationNeeded = false;
    try {
      const apiCfg = getApiConfig();
      if (apiCfg.key && apiCfg.url && enclavePinnedCosignPubkey) {
        const now = Date.now();
        const cached = cosignConfigCache;
        const fresh = cached && (now - cached.fetchedAt) < 60_000;
        let riftPubkey = cached?.publicKey ?? null;
        if (!fresh) {
          try {
            const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
            const cosignCfg = await apiClient.getCosignConfig();
            riftPubkey = (cosignCfg.enabled && cosignCfg.publicKey) ? cosignCfg.publicKey : null;
            cosignConfigCache = { publicKey: riftPubkey, fetchedAt: now };
          } catch {
            // Keep stale cache on transient error rather than flapping the UI.
            if (cached) riftPubkey = cached.publicKey;
          }
        }
        if (riftPubkey) {
          cosignRotationNeeded = riftPubkey.toLowerCase() !== enclavePinnedCosignPubkey.toLowerCase();
        }
      }
    } catch { /* non-fatal — UI stays hidden on any error */ }

    return {
      // setupComplete = KMS blob exists. Dashboard handles the rest (Start button if enclave not initialized).
      setupComplete: isSetupComplete(),
      unlocked: isSensitiveUnlocked(),
      agentRunning: poller?.isRunning() ?? false,
      // True when TOTP exists in enclave but user never acknowledged the QR.
      // UI uses this to show the QR on immediate resume (scenario 1).
      totpSetupPending: twoFactorEnabled && !isTotpSetupAcknowledged(),
      enclaveMode: true, // Always — local-mode was wiped (Pillar 4)
      enclaveConnected: (enclaveSigner?.isConnected && enclaveSigner?.isHealthy) ?? false,
      twoFactorEnabled,
      twoFactorEnforceable, // UI: only show 2FA field when this is true
      // Pillar 8: no flag — derived from enclave state (has any trusted devices?)
      trustedDevicesEnabled: true, // Always true — enforcement based on device list
      agentState,
      cosignRotationNeeded, // UI: show Re-pair panel only when pubkey actually mismatches
    };
  });

  app.get('/agent-status', async () => {
    const status = poller?.getStatus() ?? lastPresenceStatus;
    return { ...status, agentState };
  });

  // Pillar 8: one-time TOTP setup retrieval (for when QR was generated but never shown)
  app.get('/totp-setup', async () => {
    if (cachedTotpUri) {
      return { totpUri: cachedTotpUri };
    }
    return { totpUri: null };
  });

  // Confirm TOTP setup — user must enter a valid code from their authenticator.
  // This is cryptographic proof they scanned and saved the QR.
  // Clears totpSetupPending so the UI allows dashboard access.
  app.post('/acknowledge-totp-setup', async (req) => {
    const body = req.body as { code?: string };
    if (!body?.code || body.code.length < 6) {
      return { error: 'Enter the 6-digit code from your authenticator app' };
    }
    if (!isTwoFactorEnabledFlag()) {
      return { error: '2FA not configured — cannot verify' };
    }
    if (!enclaveSigner?.isConnected) {
      return { error: 'Enclave not connected — cannot verify TOTP' };
    }
    try {
      const result = await enclaveSigner.verifyTotp(body.code, 'confirm_setup');
      if (!result.valid) {
        return { error: 'Invalid code — scan the QR code above and enter the code from your authenticator app' };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'TOTP verification failed' };
    }
    setTotpSetupAcknowledged(true);
    cachedTotpUri = undefined;
    return { success: true };
  });

  app.get('/logs', async () => getLogs());

  app.delete('/logs', async () => {
    clearLogs();
    return { success: true };
  });

  // ===== Seed / Vault =====

  app.post('/generate-seed', async () => {
    return { seedPhrase: generateSeedPhrase() };
  });

  // Rate limit for seed setup — max 5 attempts per 15 minutes
  let setupAttempts: number[] = [];
  const SETUP_MAX_ATTEMPTS = 5;
  const SETUP_WINDOW_MS = 15 * 60_000;

  app.post('/setup-seed', async (req) => {
    // Rate limit
    const now = Date.now();
    setupAttempts = setupAttempts.filter(t => now - t < SETUP_WINDOW_MS);
    if (setupAttempts.length >= SETUP_MAX_ATTEMPTS) {
      return { error: `Too many setup attempts. Try again in ${Math.ceil((setupAttempts[0] + SETUP_WINDOW_MS - now) / 60_000)} minutes.` };
    }
    setupAttempts.push(now);

    // Guard: reject if wallet is already set up (prevents attacker from replacing seed)
    if (isSetupComplete()) {
      return { error: 'Wallet is already set up. Use reset to reconfigure.' };
    }

    const { seedPhrase, password, setupToken, mfaCode, devicePubkey, notificationEmail, serverUrl, apiKey: setupApiKey } = req.body as { seedPhrase: string; password: string; setupToken?: string; mfaCode?: string; devicePubkey?: string; notificationEmail?: string; serverUrl?: string; apiKey?: string };

    // Verify one-time setup token (generated by CloudFormation, prevents unauthorized setup)
    // Uses a .lock file for atomic consumption — prevents concurrent /setup-seed from both succeeding.
    const setupTokenPath = `${process.env.HOME}/.rift-agent/setup-token`;
    const setupLockPath = setupTokenPath + '.lock';
    const { readFileSync: readSetup, unlinkSync: unlinkSetup, writeFileSync: writeSetup, existsSync: existsSetup, statSync: statSetup } = await import('fs');

    // Stale-lock reclaim: the lock file lives on the persistent home dir (not
    // /tmp), so a Node crash mid-setup would leave it in place and block every
    // future attempt until manual cleanup. If an existing lock is older than
    // SETUP_LOCK_MAX_AGE_MS we treat it as abandoned and unlink it — a
    // legitimate setup completes in ~10s (STS + KMS + AES), so 5 minutes is
    // comfortably above any real run while still recovering quickly.
    const SETUP_LOCK_MAX_AGE_MS = 5 * 60 * 1000;
    if (existsSetup(setupLockPath)) {
      let stale = false;
      try {
        const age = Date.now() - statSetup(setupLockPath).mtimeMs;
        if (age > SETUP_LOCK_MAX_AGE_MS) stale = true;
      } catch { stale = true; } // can't stat → assume bogus, reclaim
      if (stale) {
        try { unlinkSetup(setupLockPath); } catch { /* ignore */ }
      } else {
        return { error: 'Setup already in progress. Please wait a moment and try again.' };
      }
    }
    // Atomic create — fails if another request wrote the lock between our
    // stale-check and this write (tight race window, but handled cleanly).
    try { writeSetup(setupLockPath, String(process.pid), { flag: 'wx' }); } catch {
      return { error: 'Setup already in progress. Please wait a moment and try again.' };
    }

    // Validate token but DON'T consume yet — only consume after successful seed setup.
    // Lock is held until the entire setup completes or fails (prevents concurrent race).
    let tokenValid = false;
    try {
      if (existsSetup(setupTokenPath)) {
        const expectedToken = readSetup(setupTokenPath, 'utf-8').trim();
        if (expectedToken && expectedToken !== setupToken) {
          try { unlinkSetup(setupLockPath); } catch {}
          return { error: 'Invalid setup token. Check your CloudFormation stack outputs or READY.txt on the server.' };
        }
        tokenValid = true;
      }
    } catch {
      try { unlinkSetup(setupLockPath); } catch {}
      return { error: 'Failed to validate setup token.' };
    }
    if (!validateSeedPhrase(seedPhrase)) {
      try { unlinkSetup(setupLockPath); } catch {}
      return { error: 'Invalid seed phrase. Must be a valid BIP-39 mnemonic.' };
    }

    // Validate RIFT API key + server URL BEFORE any destructive action (MFA
    // consumption, KMS data-key generation, seed encryption, setup-token
    // consumption). A typo here used to leave the user with an encrypted seed
    // tied to an unusable RIFT connection and no way to retry without wiping
    // the wallet — now a bad paste just returns an error and the form stays
    // ready for another attempt.
    if (serverUrl && setupApiKey) {
      try {
        const probeClient = new RiftApiClient(serverUrl, setupApiKey, INSTANCE_ID);
        await probeClient.getStatus();
      } catch (probeErr) {
        try { unlinkSetup(setupLockPath); } catch {}
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        return {
          error: `RIFT server rejected the API key or URL. Double-check both and try again. (${msg})`,
          code: 'RIFT_AUTH_FAILED',
        };
      }
    }

    try {
      // Enclave-production is the only path. The startup guard above already
      // refused to boot unless RIFT_ENCLAVE_MODE=1; the runtime dev-mode
      // override (RIFT_ENCLAVE_DEV) was removed with the local-signing wipe.
      {
        // KMS-encrypt the seed IMMEDIATELY. Never store it in the password vault.
        // Only the enclave with correct PCR0 can decrypt via KMS relay.
        const kmsKeyArn = getKmsKeyArn();
        if (!kmsKeyArn) {
          return { error: 'KMS key ARN not found in config. Re-run the installer.' };
        }

        // Envelope encryption: random AES key encrypts the mnemonic,
        // KMS encrypts the AES key. Enclave decrypts AES key via KMS relay.
        //
        // SECURITY: GenerateDataKey requires MFA — the KMS key policy only allows it
        // via the MFA-protected update role. This prevents root from generating new
        // data keys to create fake seed blobs (DoS prevention).
        if (!mfaCode || mfaCode.length < 6) {
          return { error: 'AWS MFA code required for seed encryption', code: 'MFA_REQUIRED' };
        }

        // Read MFA credentials from enclave.env
        const { readFileSync: readEnv } = await import('fs');
        let mfaRoleArn = '', mfaSerial = '', mfaAccessKeyId = '', mfaSecretAccessKey = '';
        try {
          const envFile = readEnv(`${process.env.HOME}/.rift-agent/enclave.env`, 'utf-8');
          for (const line of envFile.split('\n')) {
            const [k, ...v] = line.split('=');
            const val = v.join('=').trim();
            if (k === 'RIFT_KMS_UPDATE_ROLE_ARN') mfaRoleArn = val;
            if (k === 'RIFT_MFA_SERIAL') mfaSerial = val;
            if (k === 'RIFT_MFA_ACCESS_KEY_ID') mfaAccessKeyId = val;
            if (k === 'RIFT_MFA_SECRET_ACCESS_KEY') mfaSecretAccessKey = val;
          }
        } catch { /* ignore */ }

        if (!mfaRoleArn || !mfaSerial || !mfaAccessKeyId || !mfaSecretAccessKey) {
          return { error: 'MFA credentials not configured. Re-run the installer.' };
        }

        // Assume MFA-protected update role
        console.log(`[setup] STS AssumeRole: role=${mfaRoleArn}, serial=${mfaSerial}, keyId=${mfaAccessKeyId}, region=${getAwsRegion()}, codeLen=${mfaCode.length}`);
        const { STSClient, AssumeRoleCommand } = await import('@aws-sdk/client-sts');
        const stsClient = new STSClient({
          region: getAwsRegion(),
          credentials: { accessKeyId: mfaAccessKeyId, secretAccessKey: mfaSecretAccessKey },
        });

        let mfaCreds;
        try {
          const stsResult = await stsClient.send(new AssumeRoleCommand({
            RoleArn: mfaRoleArn,
            RoleSessionName: 'rift-seed-setup',
            SerialNumber: mfaSerial,
            TokenCode: mfaCode,
            DurationSeconds: 900,
          }));
          if (!stsResult.Credentials) {
            return { error: 'MFA verification failed — no credentials returned' };
          }
          mfaCreds = {
            accessKeyId: stsResult.Credentials.AccessKeyId!,
            secretAccessKey: stsResult.Credentials.SecretAccessKey!,
            sessionToken: stsResult.Credentials.SessionToken!,
          };
        } catch (stsErr) {
          const msg = stsErr instanceof Error ? stsErr.message : String(stsErr);
          const name = stsErr instanceof Error ? stsErr.name : 'unknown';
          console.error(`[setup] STS AssumeRole failed: name=${name} message=${msg}`);
          const isInvalidCode = msg.includes('MultiFactorAuthentication') || msg.includes('invalid MFA') || msg.includes('token code');
          return {
            error: isInvalidCode ? 'Invalid or expired MFA code. Try again with a fresh code.' : `MFA verification failed: ${msg}`,
            code: isInvalidCode ? 'MFA_INVALID' : 'MFA_ERROR',
          };
        }

        // Generate data key with MFA-protected credentials
        const { KMSClient, GenerateDataKeyCommand } = await import('@aws-sdk/client-kms');
        const kmsClient = new KMSClient({ region: getAwsRegion(), credentials: mfaCreds });

        const dataKeyResult = await kmsClient.send(new GenerateDataKeyCommand({
          KeyId: kmsKeyArn,
          KeySpec: 'AES_256',
        }));
        if (!dataKeyResult.Plaintext || !dataKeyResult.CiphertextBlob) {
          return { error: 'KMS GenerateDataKey failed.' };
        }

        // AES-GCM encrypt the mnemonic with the plaintext data key
        const dataKey = Buffer.from(dataKeyResult.Plaintext);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', dataKey, iv);
        const encrypted = Buffer.concat([cipher.update(seedPhrase, 'utf-8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        const ciphertext = Buffer.concat([encrypted, tag]); // AES-GCM ciphertext + tag

        // Zeroize plaintext data key from memory immediately
        dataKey.fill(0);

        // Build the blob JSON that the Rust enclave expects
        const seedBlob = JSON.stringify({
          ciphertext: ciphertext.toString('hex'),
          iv: iv.toString('hex'),
          key_id: kmsKeyArn,
          encrypted_data_key: Buffer.from(dataKeyResult.CiphertextBlob).toString('hex'),
          content_hash: crypto.createHash('sha256').update(seedPhrase, 'utf-8').digest('hex'),
        });

        // Persist the RIFT API config + fetch RPC URLs BEFORE writing the seed
        // blob. Rationale: the seed blob is the "setup is complete" signal that
        // isSetupComplete() depends on, so it must be the last persistent write.
        // If setApiConfig() were to fail AFTER the blob was written, isSetupComplete
        // would still be false (no apiKey) but the setup token would have been
        // consumed — permanently locking the wallet out of retry. Committing
        // apiKey first means any failure here leaves the blob unwritten, the
        // token intact, and the whole setup fully retriable.
        if (serverUrl && setupApiKey) {
          setApiConfig(serverUrl, setupApiKey);
          try {
            const riftClient = new RiftApiClient(serverUrl, setupApiKey, INSTANCE_ID);
            const riftStatus = await riftClient.getStatus();
            const rpc = (riftStatus as unknown as Record<string, unknown>).rpc as Record<string, string> | undefined;
            if (rpc) {
              setRpcUrls({
                ETHEREUM: rpc.ETHEREUM || '',
                POLYGON: rpc.POLYGON || '',
                TRON: rpc.TRON || '',
              });
              if (rpc.TRONGRID_API_KEY) {
                process.env.TRONGRID_API_KEY = rpc.TRONGRID_API_KEY;
              }
              console.log('[setup] RPC URLs fetched from RIFT');
            }
          } catch (rpcErr) {
            console.warn('[setup] Failed to fetch RPC URLs (non-fatal, will retry on /start):', rpcErr instanceof Error ? rpcErr.message : rpcErr);
          }
        }

        // Commit the seed blob — this is the point of no return: isSetupComplete()
        // flips to true after this write, and any subsequent failure still leaves
        // a fully usable wallet (apiKey persisted, seed persisted, session can be
        // recreated on login).
        setKmsSeedBlob(seedBlob);

        // Consume the one-time setup token AFTER the seed is safely on disk.
        // If this unlink somehow failed (e.g., permission flap), the seed is
        // stored and isSetupComplete() returns true — the next attempt would be
        // blocked at the "Wallet already set up" guard, which is the correct
        // end-state. The dangling token file would be harmless (no longer
        // accepted by the guard because isSetupComplete short-circuits earlier).
        if (tokenValid) {
          try { unlinkSetup(setupTokenPath); } catch {}
        }

        // Session setup (in-memory only — cannot leave persistent partial state).
        unlockSensitiveStore(password);
        resetAutoLockTimer();
        const newToken = createSessionToken(signingSecret);
        grantSensitiveAuth(newToken);

        // Pillar 8: NO sensitive data stored on disk between setup and start.
        // Device pubkey + notification email returned in response → browser passes to /start.

        console.log('[setup] Seed KMS-encrypted and stored. Agent cannot decrypt — only enclave can.');
        return { success: true, token: newToken, gasWalletAddress: '(available after agent start)', firstDepositAddress: '(available after agent start)', notificationEmail: notificationEmail || undefined, devicePubkey: devicePubkey || undefined };
      }

      // Local/dev-mode /setup-seed branch removed — enclave KMS flow is the
      // only path. The `if` above (isEnclaveMode + !RIFT_ENCLAVE_DEV) is now
      // always true in production; the module-level startup guard in
      // server.ts boot ensures the agent refuses to start without enclave
      // mode. Execution cannot reach here under any supported configuration.
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Failed to setup seed' };
    } finally {
      // Always release the setup lock — whether success, early return, or exception.
      try { unlinkSetup(setupLockPath); } catch {}
    }
  });

  app.post('/unlock', async (req) => {
    const { password } = req.body as { password: string };

    const now = Date.now();
    if (now < lockoutUntil) {
      const remainingSeconds = Math.ceil((lockoutUntil - now) / 1000);
      return { error: `Too many failed attempts. Try again in ${remainingSeconds}s.` };
    }

    try {
      // Unlock sensitive store first
      unlockSensitiveStore(password);
    } catch {
      failedAttempts++;
      const lockoutDuration = getLockoutSeconds();
      if (lockoutDuration > 0) {
        lockoutUntil = Date.now() + lockoutDuration * 1000;
        return { error: `Incorrect password. Too many failed attempts. Try again in ${lockoutDuration}s.` };
      }
      return { error: 'Incorrect password' };
    }

    // Enclave-only: sensitive store unlocked above, no local vault to decrypt.
    // Gas wallet address is derived inside the enclave on agent start.
    resetAutoLockTimer();
    failedAttempts = 0;
    lockoutUntil = 0;
    return { success: true, gasWalletAddress: '(enclave mode — start agent to derive)' };
  });

  app.post('/lock', async () => {
    lock();
    return { success: true };
  });

  // ===== Agent Poller =====

  let startInProgress = false;

  app.post('/start', async (req, reply) => {
    // Concurrency guard — prevent two concurrent /start calls from corrupting enclave provisioning
    if (startInProgress) {
      return reply.code(409).send({ error: 'Start already in progress', code: 'START_IN_PROGRESS' });
    }
    startInProgress = true;

    try {
    // Pillar 8: /start requires an existing valid session (from /auth login).
    // No inline password + RIFT 2FA — RIFT has zero auth authority.
    // The session was already authenticated (device + password + TOTP via enclave).
    const authToken = req.headers.authorization?.substring(7);
    if (!authToken || !isSessionValid(authToken)) {
      startInProgress = false;
      return reply.code(403).send({ error: 'Valid session required — log in first', code: 'SESSION_REQUIRED' });
    }
    const { notificationEmail: startNotificationEmail, devicePubkey: startDevicePubkey } = (req.body as { notificationEmail?: string; devicePubkey?: string } | null) || {};

    // Enclave mode is the only mode — local-vault path was wiped (Pillar 4).
    // A module-level startup guard in server.ts boot ensures the agent refuses
    // to come up at all if RIFT_ENCLAVE_MODE !== '1', so by the time a /start
    // request lands there is no other path to take.

    const apiConfig = getApiConfig();
    if (!apiConfig.key) {
      return { error: 'API key not configured.' };
    }

    let rpcUrls = getRpcUrls();
    if (!rpcUrls.ETHEREUM && !rpcUrls.POLYGON && !rpcUrls.TRON) {
      return { error: 'No RPC URLs configured.' };
    }

    if (poller?.isRunning()) {
      return { error: 'Agent is already running.' };
    }

    // SECURITY: NO outbound RIFT calls here — URL integrity check happens after
    // enclave connection + snapshot restore. RPC refresh is deferred until after verification.
    // (Pillar 4: root attacker cannot redirect agent to fake RIFT before enclave verifies URL)

    const callbacks: PollerCallbacks = {
      onTasksFound: (count) => {
        console.log(`[poller] ${count} task(s) found`);
      },
      onTaskComplete: (log) => {
        addLog(log);
        console.log(`[poller] Task complete: ${log.taskId}`);
      },
      onTaskError: (log) => {
        addLog(log);
        console.error(`[poller] Task error: ${log.taskId} — ${log.message}`);
      },
      onTaskWaiting: (log) => {
        addLog(log);
        console.log(`[poller] Task waiting: ${log.taskId} — ${log.message}`);
      },
      onProgress: (log) => {
        addLog(log);
      },
      onPollError: (error) => {
        console.error(`[poller] Poll error: ${error.message}`);
      },
      onStatusUpdate: (status) => {
        lastPresenceStatus = status;
      },
      onBlocked: (reason) => {
        console.warn(`[poller] Blocked: ${reason}`);
      },
    };

    // ─── Enclave mode: signing delegated to Nitro Enclave via vsock ───
    try {
      // Pillar 8: reuse auto-connected signer if available
        let signer: EnclaveSigner;
        let isReusedConnection = false;
        if (enclaveSigner?.isConnected) {
          signer = enclaveSigner;
          isReusedConnection = true;
          console.log('[enclave] Reusing auto-connected enclave signer');
        } else {
          if (!process.env.RIFT_ENCLAVE_PCR0) {
            return {
              error: 'RIFT_ENCLAVE_PCR0 is required in production enclave mode.',
            };
          }
          const expectedPcrs = {
            pcr0: process.env.RIFT_ENCLAVE_PCR0!,
            pcr1: process.env.RIFT_ENCLAVE_PCR1 || undefined,
            pcr2: process.env.RIFT_ENCLAVE_PCR2 || undefined,
          };

          signer = new EnclaveSigner({
            kmsRelayHandler: createKmsRelayHandler(),
            expectedPcrs,
          });
          await signer.connect();
          console.log('[enclave] Connected to signing enclave');

          const { sessionPubkey, verified } = await signer.getAttestation();
          // `verified` is always true in production — the old "accepted (dev)"
          // branch was removed with the Pillar 4 wipe. Log kept for operators.
          console.log(`[enclave] Attestation ${verified ? 'verified' : 'unverified'}, session pubkey: ${sessionPubkey.slice(0, 16)}...`);

        } // end of else (new connection)

        // Import seed into the enclave (production only — dev-mode import path
        // removed with the local-vault wipe; the enclave never sees plaintext).
        let evmXpub: string;
        let tronXpub: string;
        let totpUri: string | undefined;

        // Read KMS-encrypted seed blob stored during /setup-seed. Agent never
        // has the plaintext — only the enclave can decrypt via KMS relay with
        // Recipient attestation binding the decrypt to the current PCR0.
        const encryptedBlob = getKmsSeedBlob();
        if (!encryptedBlob) {
          if (!isReusedConnection) signer.disconnect();
          return { error: 'No KMS-encrypted seed found. Run seed setup first.' };
        }

        try {
          const result = await signer.importSeed(encryptedBlob);
          evmXpub = result.evmXpub;
          tronXpub = result.tronXpub;
          totpUri = result.totpUri;
          setStoredXpubs(evmXpub, tronXpub);
          console.log('[enclave] Seed imported via KMS relay');
          if (totpUri) {
            console.log('[enclave] TOTP generated by enclave (Pillar 8)');
            cachedTotpUri = totpUri;
            // NOT persisted to disk — TOTP URI contains the secret.
            // If agent restarts before user scans QR, they go through recovery.
          }
        } catch (importErr) {
          // Seed already imported (enclave still running from previous agent start)
          if (importErr instanceof Error && importErr.message.includes('already imported')) {
            console.log('[enclave] Seed already in enclave — reading stored xpubs for registration');
            const stored = getStoredXpubs();
            evmXpub = stored.evmXpub;
            tronXpub = stored.tronXpub;
            // Use cached TOTP data from previous /start attempt (if /start failed mid-way)
            // Memory-only — TOTP URI contains the secret, never written to disk.
            if (!totpUri && cachedTotpUri) {
              totpUri = cachedTotpUri;
              console.log('[enclave] Using cached TOTP URI from previous attempt');
            }
          } else {
            throw importErr;
          }
        }

        // Restore enclave config snapshot (TOTP, allowlist, policy) if available
        try {
          const snapshot = getEnclaveSnapshot();
          if (snapshot) {
            const result = await signer.restoreSnapshot(snapshot);
            console.log(`[enclave] Config snapshot restored (version: ${result.version})`);
          } else {
            console.log('[enclave] No config snapshot found — enclave starts with default config');
          }
        } catch (err) {
          console.warn('[enclave] Snapshot restore failed (non-fatal):', err instanceof Error ? err.message : err);
        }

        // SECURITY: Verify config.json RIFT URL matches enclave's stored URL BEFORE any outbound connection.
        // This prevents a root attacker from editing config.json to redirect the agent to a fake RIFT server.
        // (Security hardening Phase 4)
        try {
          const riftConfig = await signer.getRiftConfig();
          if (riftConfig.riftApiUrl) {
            const configUrl = getApiConfig().url;
            if (configUrl && configUrl !== riftConfig.riftApiUrl) {
              if (!isReusedConnection) signer.disconnect();
              console.error(`[SECURITY] RIFT URL MISMATCH: config.json has "${configUrl}" but enclave has "${riftConfig.riftApiUrl}" — possible MITM`);
              return { error: 'RIFT URL mismatch — config.json may have been tampered with. The stored RIFT server URL does not match the enclave.' };
            }
          }
          // If enclave has no stored URL (first provisioning), accept config.json URL — will be stored during pubkey provisioning
        } catch (err) {
          // Fail closed — if we can't verify RIFT config, refuse to start.
          // Exception: if the enclave has no stored URL (first provisioning), allow startup.
          const errMsg = err instanceof Error ? err.message : String(err);
          if (errMsg.includes('NOT_PROVISIONED') || errMsg.includes('not set')) {
            console.log('[enclave] No stored RIFT URL yet (first provisioning) — skipping URL check');
          } else {
            if (!isReusedConnection) signer.disconnect();
            console.error('[SECURITY] Failed to verify RIFT config — refusing to start:', errMsg);
            return { error: 'Failed to verify RIFT server configuration with enclave. Cannot start safely.' };
          }
        }

        enclaveSigner = signer;

        // Sync 2FA flag EARLY — before xpub registration which may fail with PCR0.
        // Once the enclave has TOTP configured, persist the flag so the unlock page
        // requires TOTP even if startup is interrupted. This prevents password-only
        // access when TOTP exists but the QR was never shown to the user.
        try {
          const enclStatus = await signer.getStatus();
          if (enclStatus.totpConfigured) {
            syncTwoFactorEnabledFlag(true);
          }
        } catch { /* non-fatal — flag syncs on next /status poll too */ }

        // URL verified — NOW safe to make outbound RIFT calls.
        // Refresh RPC URLs from server (deferred from before URL check — Pillar 4).
        try {
          const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
          const status = await apiClient.getStatus();
          const rpc = (status as unknown as Record<string, unknown>).rpc as Record<string, string> | undefined;
          if (rpc) {
            setRpcUrls({
              ETHEREUM: rpc.ETHEREUM || '',
              POLYGON: rpc.POLYGON || '',
              TRON: rpc.TRON || '',
            });
            rpcUrls = getRpcUrls();
            if (rpc.TRONGRID_API_KEY) {
              process.env.TRONGRID_API_KEY = rpc.TRONGRID_API_KEY;
            }
          }
        } catch {
          // Non-fatal: use stored RPC URLs
        }

        // Pillar 8: auto-reconnect callbacks instead of giving up
        signer.onPaused = () => {
          console.warn('[enclave] Connection paused — stopping poller, entering INERT');
          poller?.stop();
          poller = null;
          agentState = 'INERT';
        };
        signer.onReconnected = () => {
          console.log('[enclave] Reconnected — restoring snapshot, state = INERT');
          // Restore snapshot after reconnect
          try {
            const snap = getEnclaveSnapshot();
            if (snap) signer.restoreSnapshot(snap).catch(() => {});
          } catch { /* non-fatal */ }
          agentState = 'INERT';
        };
        signer.onConnectionLost = () => {
          // Fallback for fatal disconnect (reconnect loop gave up)
          console.error('[enclave] Connection lost permanently');
          poller?.stop();
          poller = null;
          enclaveSigner = null;
          agentState = 'SETUP';
        };
        signer.startKeepalive();

        // Pillar 8: Auto-trust first device + set email config BEFORE cosign provisioning.
        // These are PROVISIONING_ACTIONS — allowed while is_provisioned()=false.
        // After set_rift_pubkey, is_provisioned()=true and dummy codes no longer accepted.
        // Check enclave device list (not totpUri) — handles reset_wallet + re-setup.
        if (startDevicePubkey && startDevicePubkey.length === 64) {
          try {
            const existingDevices = await signer.listTrustedDevices();
            const alreadyTrusted = existingDevices.some(d => d.pubkey === startDevicePubkey);
            if (existingDevices.length === 0 || !alreadyTrusted) {
              const setupDeviceInfo = parseDeviceInfo(req.headers['user-agent'] || '');
              const setupDeviceIp = getClientIp(req);
              const setupDeviceLabel = setupDeviceInfo.summary; // e.g. "Chrome on Windows (Desktop)"
              const enclStatus = await signer.getStatus();
              await signer.updateConfig({
                phase: 1, action: 'add_trusted_device',
                params: { pubkey: startDevicePubkey, label: setupDeviceLabel, ip: setupDeviceIp },
                totpCode: '000000', configVersion: enclStatus.configVersion,
              });
              await signer.updateConfig({
                phase: 2, action: 'add_trusted_device',
                params: { pubkey: startDevicePubkey, label: setupDeviceLabel, ip: setupDeviceIp },
                totpCode: '000001', configVersion: enclStatus.configVersion,
              });
              console.log(`[enclave] First device auto-trusted: ${setupDeviceLabel}, ip=${setupDeviceIp}`);
              try { const snap = await signer.getSnapshot(); setEnclaveSnapshot(snap.data); } catch {}
            } else {
              console.log(`[enclave] Device already trusted: ${startDevicePubkey.slice(0, 16)}...`);
            }
            // Mirror to RIFT for monitoring dashboard (with geo-location)
            try {
              const apiCfg = getApiConfig();
              if (apiCfg.key && apiCfg.url) {
                const allDevices = await signer.listTrustedDevices();
                for (const d of allDevices) {
                  const loc = d.ip ? await geoLocateIp(d.ip) : '';
                  await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
                    body: JSON.stringify({ action: 'add', pubkey: d.pubkey, label: d.label, ip: d.ip, location: loc }),
                    signal: AbortSignal.timeout(10_000),
                  }).catch(() => {});
                }
                console.log(`[enclave] Mirrored ${allDevices.length} device(s) to RIFT`);
              }
            } catch { /* non-fatal — RIFT mirror is monitoring only */ }
          } catch (trustErr) {
            console.warn('[enclave] First device auto-trust failed:', trustErr instanceof Error ? trustErr.message : trustErr);
          }
        }

        if (startNotificationEmail && startNotificationEmail.includes('@')) {
          const email = startNotificationEmail.trim();
          if (email) {
            let fromAddress = 'noreply@defi-tracker.local';
            let riftResendKey = '';
            try {
              const apiCfg = getApiConfig();
              if (apiCfg.key && apiCfg.url) {
                console.log(`[enclave] Fetching email config from RIFT: ${apiCfg.url}/api/agent/email-config`);
                const res = await fetch(`${apiCfg.url}/api/agent/email-config`, {
                  headers: { Authorization: `Bearer ${apiCfg.key}` },
                  signal: AbortSignal.timeout(10_000),
                });
                if (res.ok) {
                  const riftEmail = await res.json() as { resendApiKey?: string; fromAddress?: string; message?: string };
                  console.log(`[enclave] RIFT email-config response: hasResendKey=${!!riftEmail.resendApiKey}, fromAddress=${riftEmail.fromAddress || 'none'}${riftEmail.message ? `, message=${riftEmail.message}` : ''}`);
                  if (riftEmail.resendApiKey) riftResendKey = riftEmail.resendApiKey;
                  if (riftEmail.fromAddress) fromAddress = riftEmail.fromAddress;
                } else {
                  console.warn(`[enclave] RIFT email-config fetch failed: HTTP ${res.status}`);
                }
              } else {
                console.warn('[enclave] No RIFT API config — cannot fetch email config');
              }
            } catch (fetchErr) {
              console.warn('[enclave] RIFT email-config fetch error:', fetchErr instanceof Error ? fetchErr.message : fetchErr);
            }
            if (!riftResendKey) {
              console.warn('[enclave] Resend API key not available from RIFT — device verification emails need RIFT email config.');
            } else {
              console.log('[enclave] Resend API key fetched from RIFT successfully');
            }
            try {
              const enclStatus = await signer.getStatus();
              await signer.updateConfig({
                phase: 1, action: 'set_email_config',
                params: { merchant_email: email, from_address: fromAddress, resend_api_key: riftResendKey },
                totpCode: '000000', configVersion: enclStatus.configVersion,
              });
              await signer.updateConfig({
                phase: 2, action: 'set_email_config',
                params: { merchant_email: email, from_address: fromAddress, resend_api_key: riftResendKey },
                totpCode: '000001', configVersion: enclStatus.configVersion,
              });
              console.log(`[enclave] Email config set: ${email}`);
              try { const snap = await signer.getSnapshot(); setEnclaveSnapshot(snap.data); } catch {}
            } catch (emailErr) {
              console.warn('[enclave] Failed to set email config:', emailErr instanceof Error ? emailErr.message : emailErr);
            }
          }
        }

        // Provision RIFT co-sign public key to enclave FIRST (if enabled).
        // This sets merchant_id + rift_api_url in the enclave, which is required
        // for attestation-verified xpub registration (sign_xpub_binding needs merchant_id).
        // set_rift_pubkey is a PROVISIONING_ACTION — allowed before enclave is fully provisioned.
        // On a fresh enclave (no TOTP, no pubkey), dummy TOTP codes pass through.
        const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
        try {
          const cosignConfig = await apiClient.getCosignConfig();
          if (cosignConfig.enabled && cosignConfig.publicKey) {
            const enclaveStatus = await signer.getStatus();
            console.log(`[enclave] RIFT co-sign enabled, pubkey: ${cosignConfig.publicKey.slice(0, 16)}...`);
            console.log(`[enclave] Enclave config version: ${enclaveStatus.configVersion}`);

            // Auto-provision if enclave doesn't have cosign pubkey yet
            if (!enclaveStatus.provisioned) {
              console.log('[enclave] Provisioning RIFT co-sign pubkey to enclave...');
              // Include RIFT API URL + merchantId for enclave storage (Phase 4)
              const provisionApiConfig = getApiConfig();
              // Fetch merchantId from RIFT server status
              let provisionMerchantId = '';
              try {
                const statusData = await apiClient.getStatus();
                provisionMerchantId = statusData.merchant?.id ?? '';
              } catch { /* non-fatal — merchantId stored on next restart */ }
              const provisionParams = {
                pubkey: cosignConfig.publicKey,
                rift_api_url: provisionApiConfig.url,
                merchant_id: provisionMerchantId,
              };

              // Phase 1: queue
              await signer.updateConfig({
                phase: 1,
                action: 'set_rift_pubkey',
                params: provisionParams,
                totpCode: '000000', // No TOTP secret yet — passes through
                configVersion: enclaveStatus.configVersion,
              });
              // Phase 2: apply (different code)
              await signer.updateConfig({
                phase: 2,
                action: 'set_rift_pubkey',
                params: provisionParams,
                totpCode: '000001',
                configVersion: enclaveStatus.configVersion,
              });
              console.log('[enclave] RIFT co-sign pubkey provisioned to enclave');

              // Save snapshot so pubkey persists across restarts
              try {
                const snap = await signer.getSnapshot();
                setEnclaveSnapshot(snap.data);
              } catch (snapErr) {
                console.warn('[enclave] Snapshot save after pubkey provision failed (non-fatal):', snapErr);
              }
            }
          } else {
            console.log('[enclave] RIFT co-sign not enabled');
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error('[enclave] Failed to provision co-sign config:', errMsg);
          return { error: `Co-sign provisioning failed: ${errMsg}. Without co-sign, config changes would accept dummy TOTP codes.` };
        }

        // Register xpubs with RIFT server using attestation-verified binding (Phase 3).
        // Must happen AFTER cosign provisioning (which sets merchant_id in the enclave).
        async function registerXpubWithAttestation(xpub: string, network: 'ETHEREUM' | 'POLYGON' | 'TRON') {
          const challenge = await apiClient.getRegistrationChallenge(network);
          const binding = await signer.signXpubBinding(xpub, network, INSTANCE_ID, challenge.nonce);
          console.log(`[enclave] xpub binding signed for ${network}, merchantId: ${binding.merchantId}`);
          await apiClient.registerWallet(xpub, network, {
            bindingSignature: binding.bindingSignature,
            attestationDocument: binding.attestationDocument,
            nonce: challenge.nonce,
          });
          console.log(`[enclave] Registered ${network} wallet xpub with attestation`);
        }

        if (evmXpub) try {
          await registerXpubWithAttestation(evmXpub, 'ETHEREUM');
          // Polygon wallet auto-created by RIFT server when ETHEREUM is registered (same xpub)
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error('[enclave] Failed to register EVM xpub:', errMsg);
          if (!isReusedConnection) { signer.disconnect(); enclaveSigner = null; }
          if (errMsg.includes('PCR0_APPROVAL_REQUIRED') || errMsg.includes('Software update requires approval') || errMsg.includes('PCR0 approval')) {
            return { error: 'A new version needs your approval before it can start. Go to your RIFT Dashboard → Settings → DeFi Settings and approve the update.', code: 'UPDATE_APPROVAL_REQUIRED' };
          }
          if (errMsg.includes('Attestation verification failed')) {
            return { error: 'Verification failed — a software update may need approval in RIFT Dashboard → Settings → DeFi Settings.', code: 'UPDATE_APPROVAL_REQUIRED' };
          }
          return { error: `Connection failed: ${errMsg}` };
        }

        if (tronXpub) try {
          await registerXpubWithAttestation(tronXpub, 'TRON');
        } catch (err) {
          const tronErrMsg = err instanceof Error ? err.message : String(err);
          if (tronErrMsg.includes('PCR0_APPROVAL_REQUIRED') || tronErrMsg.includes('Software update requires approval') || tronErrMsg.includes('PCR0 approval') || tronErrMsg.includes('Attestation verification failed')) {
            if (!isReusedConnection) { signer.disconnect(); enclaveSigner = null; }
            return { error: 'A new version needs your approval before it can start. Go to your RIFT Dashboard → Settings → DeFi Settings and approve the update.', code: 'UPDATE_APPROVAL_REQUIRED' };
          }
          console.warn('[enclave] Failed to register TRON xpub (non-fatal):', tronErrMsg);
        }

        // Pillar 8: TOTP is now self-generated during seed import (finalize_seed_import).
        // No RIFT TOTP provisioning needed — enclave generates its own.

        // Top up address pools after registration
        topUpAllPools(apiClient, { signer }).catch((err) => {
          console.warn('[enclave] Address pool top-up failed:', err instanceof Error ? err.message : err);
        });

        // Sync all trusted devices to RIFT (monitoring dashboard)
        // Uses 'sync' action to replace RIFT's list with enclave's — cleans up
        // stale devices from previous deployments.
        try {
          const devices = await signer.listTrustedDevices();
          const apiCfg = getApiConfig();
          if (apiCfg.key && apiCfg.url) {
            await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
              body: JSON.stringify({ action: 'sync', devices: devices.map(d => ({ pubkey: d.pubkey, label: d.label, ip: d.ip })) }),
              signal: AbortSignal.timeout(10_000),
            });
            console.log(`[enclave] Synced ${devices.length} trusted device(s) to RIFT`);
          }
        } catch { /* non-fatal */ }

        // Intentionally NOT clearing cachedTotpUri here anymore. If the browser
        // drops between /start's response and the user scanning the QR (e.g.
        // tab closed, laptop lid, network blip), the UI can fetch the URI back
        // from GET /totp-setup to complete setup. The cache is cleared for
        // good by /acknowledge-totp-setup once the user proves they scanned.

        // Pillar 8: Boot into INERT mode — poller, sensitive auth, and auto-lock
        // are deferred to /activate (requires TOTP). This prevents /start from
        // restoring signing capability without TOTP verification.
        agentState = 'INERT';
        console.log('[enclave] Started in INERT mode — /activate with TOTP required to enable execution');

        // Auto-migrate to v2 DEK-based encryption (non-destructive password recovery)
        try {
          const { migrateToV2, setEnclaveSealedDek, isV2Encryption } = await import('../config/store.js');
          if (!isV2Encryption()) {
            const migration = migrateToV2();
            if (migration && signer) {
              const sealed = await signer.sealDek(migration.dekHex);
              setEnclaveSealedDek(sealed.sealedDek);
              console.log('[config] Migrated to v2 DEK-based encryption (password recovery enabled)');
            }
          }
        } catch (migErr) {
          console.warn('[config] v2 migration failed (non-fatal):', migErr instanceof Error ? migErr.message : migErr);
        }

        return {
          success: true,
          mode: 'enclave',
          state: 'INERT',
          // Pillar 8: TOTP URI from enclave (first start only — recovery via RIFT cosign)
          ...(totpUri ? { totpUri } : {}),
        };
    } catch (err) {
      console.error('[enclave] Failed to start enclave mode:', err);
      return { error: `Enclave initialization failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    } finally {
      startInProgress = false;
    }
  });

  // Pillar 8: /pause replaces /stop — stops execution, keeps enclave connected
  app.post('/pause', async () => {
    poller?.stop();
    poller = null;
    if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
    agentState = 'INERT';
    console.log('[agent] Paused — task execution stopped, enclave stays connected');
    return { success: true, state: 'INERT' };
  });

  // Legacy /stop — same as /pause for backward compat
  app.post('/stop', async () => {
    poller?.stop();
    poller = null;
    if (autoLockTimer) { clearTimeout(autoLockTimer); autoLockTimer = null; }
    agentState = 'INERT';
    console.log('[agent] Stopped (legacy) — task execution stopped, enclave stays connected');
    return { success: true };
  });

  // /activate — resumes task execution (explicit manual action, session-auth
  // gated). No longer requires a separate activate TOTP (friction reduction,
  // 2026-06-16): it's a deliberate Pillar-8 relaxation, safe because the actual
  // money-movement controls remain — forwards can only reach the enclave's
  // cosign-sealed exchange deposit-address allowlist (Pillar 7), and refunds
  // still require per-action cosign + live enclave TOTP (Pillar 8). The worst a
  // stolen session can do here is start forwarding the merchant's own incoming
  // payments to the merchant's own allowlisted exchange account — not a theft
  // vector. xpub re-registration + PCR0 attestation below are unaffected.
  app.post('/activate', async (req) => {
    if (agentState === 'ACTIVE') {
      return { success: true, state: 'ACTIVE', message: 'Already active' };
    }
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }

    // Start the poller (was deferred from /start)
    if (!poller && enclaveSigner) {
      const apiConfig = getApiConfig();
      const rpcUrls = getRpcUrls();
      const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
      const callbacks: PollerCallbacks = {
        onTasksFound: (count) => console.log(`[poller] ${count} task(s) found`),
        onTaskComplete: (log) => { addLog(log); console.log(`[poller] Task complete: ${log.taskId}`); },
        onTaskError: (log) => { addLog(log); console.error(`[poller] Task error: ${log.taskId} — ${log.message}`); },
        onTaskWaiting: (log) => { addLog(log); console.log(`[poller] Task waiting: ${log.taskId} — ${log.message}`); },
        onProgress: (log) => { addLog(log); },
        onPollError: (error) => console.error(`[poller] Poll error: ${error.message}`),
        onStatusUpdate: (status) => { lastPresenceStatus = status; },
        onBlocked: (reason) => console.warn(`[poller] Blocked: ${reason}`),
      };
      poller = new TaskPoller(apiClient, rpcUrls, callbacks, enclaveSigner);
      poller.start();
    }

    // ALWAYS re-register xpubs with attestation on every activate.
    // This ensures RIFT sees the current PCR0 from the attestation document.
    // Without this, a software update (new PCR0) would bypass RIFT's PCR0 approval
    // because the xpub is already registered from the previous version.
    {
      const apiConfig2 = getApiConfig();
      const apiClient2 = new RiftApiClient(apiConfig2.url, apiConfig2.key, INSTANCE_ID);
      const stored = getStoredXpubs();

      // Helper: check if an xpub registration error is a PCR0 approval blocker
      function isPcr0Block(errMsg: string): boolean {
        return errMsg.includes('PCR0_APPROVAL_REQUIRED')
          || errMsg.includes('Software update requires approval')
          || errMsg.includes('PCR0 approval')
          || errMsg.includes('Attestation verification failed');
      }

      if (stored.evmXpub) {
        console.log('[activate] Registering EVM xpub with attestation (PCR0 check)...');
        try {
          const challenge = await apiClient2.getRegistrationChallenge('ETHEREUM');
          const binding = await enclaveSigner.signXpubBinding(stored.evmXpub, 'ETHEREUM', INSTANCE_ID, challenge.nonce);
          await apiClient2.registerWallet(stored.evmXpub, 'ETHEREUM', {
            bindingSignature: binding.bindingSignature,
            attestationDocument: binding.attestationDocument,
            nonce: challenge.nonce,
          });
          console.log('[activate] EVM xpub registered with attestation');
        } catch (regErr) {
          const errMsg = regErr instanceof Error ? regErr.message : String(regErr);
          if (isPcr0Block(errMsg)) {
            if (poller) { poller.stop(); poller = null; }
            return { error: 'A software update needs approval before activation. Go to RIFT Dashboard → Settings → DeFi Settings and approve the update.', code: 'UPDATE_APPROVAL_REQUIRED' };
          }
          console.warn('[activate] Failed to register EVM xpub:', errMsg);
        }
      }
      if (stored.tronXpub) {
        console.log('[activate] Registering TRON xpub with attestation (PCR0 check)...');
        try {
          const challenge = await apiClient2.getRegistrationChallenge('TRON');
          const binding = await enclaveSigner.signXpubBinding(stored.tronXpub, 'TRON', INSTANCE_ID, challenge.nonce);
          await apiClient2.registerWallet(stored.tronXpub, 'TRON', {
            bindingSignature: binding.bindingSignature,
            attestationDocument: binding.attestationDocument,
            nonce: challenge.nonce,
          });
          console.log('[activate] TRON xpub registered with attestation');
        } catch (regErr) {
          const errMsg = regErr instanceof Error ? regErr.message : String(regErr);
          if (isPcr0Block(errMsg)) {
            if (poller) { poller.stop(); poller = null; }
            return { error: 'A software update needs approval before activation. Go to RIFT Dashboard → Settings → DeFi Settings and approve the update.', code: 'UPDATE_APPROVAL_REQUIRED' };
          }
          console.warn('[activate] Failed to register TRON xpub:', errMsg);
        }
      }
      // Top up address pools after registration
      topUpAllPools(apiClient2, { signer: enclaveSigner }).catch(() => {});
    }

    const authToken = req.headers.authorization?.substring(7);
    if (authToken) grantSensitiveAuth(authToken);
    resetAutoLockTimer();
    agentState = 'ACTIVE';
    console.log('[agent] Activated — task execution enabled');
    return { success: true, state: 'ACTIVE' };
  });

  // ===== API Config =====

  app.get('/api-config', async () => {
    const config = getApiConfig();
    // Masked preview — enough for a human to tell the saved key apart from a
    // typo / wrong-field paste, without exposing the key. For `rift_agent_*`
    // keys the prefix is preserved so a bogus value (e.g. the setup token
    // accidentally pasted into the key field) is immediately recognisable.
    let keyPreview: string | null = null;
    if (config.key) {
      if (config.key.length <= 16) {
        keyPreview = `${config.key.slice(0, 4)}…${config.key.slice(-4)} (${config.key.length} chars — probably not a rift_agent_* key)`;
      } else {
        keyPreview = `${config.key.slice(0, 12)}…${config.key.slice(-4)}`;
      }
    }
    return { url: config.url, hasKey: config.key !== '', keyPreview };
  });

  /**
   * Probe the RIFT server with supplied (or currently saved) credentials
   * without persisting anything. Used by the Connection card "Test" button so
   * the user can verify a URL+key pair actually authenticates against RIFT
   * — the previous /health-based test only confirmed the agent was alive,
   * which was misleading when a wrong key was already saved to config.json.
   */
  app.post('/api-config/test', async (req) => {
    const body = (req.body ?? {}) as { url?: string; key?: string };
    const stored = getApiConfig();
    const url = (body.url && body.url.trim()) || stored.url;
    const key = (body.key && body.key.trim()) || stored.key;
    if (!url || !key) {
      return { success: false, error: 'Server URL and API key are both required.' };
    }
    try {
      const client = new RiftApiClient(url, key, INSTANCE_ID);
      await client.getStatus();
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post('/api-config', async (req, reply) => {
    const gate = requireSensitiveAuthGate(req);
    if (gate) return reply.code(403).send(gate);

    const { url, key } = req.body as { url: string; key: string };
    const client = new RiftApiClient(url, key, INSTANCE_ID);
    try {
      const status = await client.getStatus();
      setApiConfig(url, key);

      const rpc = (status as unknown as Record<string, unknown>).rpc as Record<string, string> | undefined;
      if (rpc) {
        setRpcUrls({
          ETHEREUM: rpc.ETHEREUM || '',
          POLYGON: rpc.POLYGON || '',
          TRON: rpc.TRON || '',
        });
        if (rpc.TRONGRID_API_KEY) {
          process.env.TRONGRID_API_KEY = rpc.TRONGRID_API_KEY;
        }
      }

      return { success: true };
    } catch {
      return { error: 'Could not connect to RIFT. Check the URL and API key.' };
    }
  });

  // ===== RPC Config =====

  app.get('/rpc-urls', async () => {
    // Mask API keys in RPC URLs — never expose to web UI
    const urls = getRpcUrls();
    const mask = (url: string) => url.replace(/\/v2\/[a-zA-Z0-9_-]+$/, '/v2/***');
    return {
      ETHEREUM: urls.ETHEREUM ? mask(urls.ETHEREUM) : '',
      POLYGON: urls.POLYGON ? mask(urls.POLYGON) : '',
      TRON: urls.TRON || '',
    };
  });

  app.post('/rpc-urls', async (req) => {
    const urls = req.body as { ETHEREUM?: string; POLYGON?: string; TRON?: string };
    setRpcUrls(urls);
    return { success: true };
  });

  // ===== Exchange Config =====

  app.get('/exchange-config/:id', async (req) => {
    const { id } = req.params as { id: string };
    const config = getExchangeConfig(id);
    if (!config) return null;
    return {
      providerId: config.providerId,
      apiBaseUrl: config.apiBaseUrl,
      hasApiKey: !!config.apiKey,
      hasApiSecret: !!config.apiSecret,
      payoutProfileId: config.payoutProfileId,
      allowlistRegistered: getOrInitAllowlistStatus().has(id),
      signingEnabled: !!config.signingEnabled,
    };
  });

  // Exchange config save/delete — cosign-only, no password fallback.
  // All changes go through: cosignGate → RIFT approval → cosign-apply → enclave verify → local apply.
  app.post('/exchange-config', async (req, reply) => {
    // No sensitive-auth gate (2026-06-12 relaxation): this only CREATES a
    // cosign request — applying it still requires RIFT owner 2FA approval
    // + the enclave's action-bound TOTP at cosign-apply.
    const config = req.body as { providerId: string; apiBaseUrl: string; apiKey: string; apiSecret?: string; payoutProfileId?: string; signingEnabled?: boolean };
    await cosignGate(reply, 'update_exchange_config', config);
  });

  app.delete('/exchange-config/:id', async (req, reply) => {
    // No sensitive-auth gate — cosign-request-only (see /exchange-config POST).
    const { id } = req.params as { id: string };
    await cosignGate(reply, 'delete_exchange_config', { providerId: id });
  });

  app.post('/test-exchange/:id', async (req) => {
    const { id: providerId } = req.params as { id: string };
    const config = getExchangeConfig(providerId);
    if (!config || !config.apiKey) {
      return { error: 'Exchange not configured' };
    }

    try {
      if (providerId === 'whitebit') {
        if (!enclaveSigner) return { error: 'Enclave not connected. Start the agent first.' };
        const client = new WhiteBitAgentClient({
          apiBaseUrl: config.apiBaseUrl,
          apiKey: config.apiKey,
          payoutProfileId: config.payoutProfileId,
          enclaveSigner,
        });
        const result = await client.healthCheck();
        return result.ok ? { success: true } : { error: result.error || 'WhiteBIT API returned an error' };
      }

      if (providerId === 'coinmania') {
        // Phase 2: sign via the enclave when signing is enabled (health check
        // hits asset-balances, which requires a signature on a signed key).
        if (config.signingEnabled && !enclaveSigner) {
          return { error: 'Enclave not connected. Start the agent first.' };
        }
        const client = new CoinmaniaAgentClient({
          apiBaseUrl: config.apiBaseUrl,
          apiKey: config.apiKey,
          ...(config.signingEnabled && enclaveSigner
            ? { signRequest: makeCoinmaniaSignRequest(enclaveSigner) }
            : {}),
        });
        await client.healthCheck();
        return { success: true };
      }

      return { error: `Unknown provider: ${providerId}` };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Connection failed' };
    }
  });

  // ===== Security / 2FA =====

  // Cache security-status for 2s — the Security page calls this 3x on mount (from 3 components).
  let securityStatusCache: { data: unknown; expiresAt: number } | null = null;

  app.get('/security-status', async (req) => {
    if (securityStatusCache && Date.now() < securityStatusCache.expiresAt) {
      // Patch per-token sensitive auth into cached response
      const cached = securityStatusCache.data as Record<string, unknown>;
      const authToken = req.headers.authorization?.substring(7);
      return {
        ...cached,
        sensitiveAuthValid: isSensitiveAuthValid(authToken),
        sensitiveAuthExpiresAt: (() => {
          const exp = authToken ? sensitiveAuthByToken.get(authToken) : undefined;
          return exp ? new Date(exp).toISOString() : null;
        })(),
      };
    }

    let twoFactorEnabled = false;
    let totpProvisioned = false;

    // RIFT is the source of truth for "is 2FA enabled"
    try {
      const tmpClient = makeApiClient();
      if (tmpClient) {
        const riftStatus = await tmpClient.getStatus();
        twoFactorEnabled = !!(riftStatus.merchant as unknown as Record<string, unknown> | undefined)?.twoFactorEnabled;
      }
    } catch { /* RIFT unreachable — fall back to enclave/local */ }

    // Check if enclave has the TOTP provisioned
    try {
      if (enclaveSigner) {
        const st = await enclaveSigner.getStatus();
        totpProvisioned = st.totpConfigured;
        if (!twoFactorEnabled) twoFactorEnabled = totpProvisioned; // fallback
        syncTwoFactorEnabledFlag(twoFactorEnabled);
      } else if (!twoFactorEnabled) {
        twoFactorEnabled = isTwoFactorEnabledFlag();
      }
    } catch { /* ignore */ }

    const result = {
      twoFactorEnabled,
      totpProvisioned,
      twoFactorEnforceable: twoFactorEnabled,
      requireTwoFactorForProviderChanges: getRequireTwoFactorForProviderChanges(),
      sensitiveAuthValid: isSensitiveAuthValid(req.headers.authorization?.substring(7)),
      sensitiveAuthExpiresAt: (() => {
        const t = req.headers.authorization?.substring(7);
        const exp = t ? sensitiveAuthByToken.get(t) : undefined;
        return exp ? new Date(exp).toISOString() : null;
      })(),
    };

    // Cache for 2s (minus per-token fields which are patched on cache hit)
    securityStatusCache = { data: result, expiresAt: Date.now() + 2000 };
    return result;
  });

  // ─── Pillar 8: Device Management ───

  app.get('/devices', async () => {
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    try {
      const devices = await enclaveSigner.listTrustedDevices();
      return {
        devices: devices.map(d => ({
          pubkey: d.pubkey,
          label: d.label,
          ip: d.ip,
          addedAt: d.addedAt,
          // Online status: we can't track this without session correlation.
          // Future: correlate with active session tokens.
        })),
      };
    } catch {
      return { error: 'Failed to list devices', code: 'ENCLAVE_ERROR' };
    }
  });

  app.post('/revoke-device', async (req, reply) => {
    const { pubkey } = req.body as { pubkey?: string };
    if (!pubkey || pubkey.length !== 64) {
      return reply.code(400).send({ error: 'pubkey must be 64-char hex' });
    }
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });
    }
    // Cosign-gated: RIFT signs the revocation, enclave verifies + requires TOTP
    await cosignGate(reply, 'remove_trusted_device', { pubkey });
  });

  // ─── Email Config (notification email + Resend API key) ───

  app.get('/notification-config', async () => {
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    try {
      const config = await enclaveSigner.getEmailConfig();
      return {
        merchantEmail: config.merchantEmail || null,
        fromAddress: config.fromAddress || null,
        // Never return the Resend API key — just whether it's set
        hasResendKey: !!config.resendApiKey,
      };
    } catch {
      return { merchantEmail: null, fromAddress: null, hasResendKey: false };
    }
  });

  app.post('/notification-config', async (req, reply) => {
    const { merchantEmail, fromAddress, resendApiKey } = req.body as {
      merchantEmail?: string; fromAddress?: string; resendApiKey?: string;
    };
    if (!merchantEmail || !merchantEmail.includes('@')) {
      return reply.code(400).send({ error: 'Valid email address required' });
    }
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });
    }
    // Cosign-gated: changing email config is a sensitive operation
    // (controls device OTP delivery + TOTP reprovision flow)
    const riftResendKey = resendApiKey || '';
    const from = fromAddress || 'noreply@defi-tracker.local';
    await cosignGate(reply, 'set_email_config', {
      merchant_email: merchantEmail.trim(),
      from_address: from,
      resend_api_key: riftResendKey,
    });
  });

  // Pillar 8: Password reset via trusted device + TOTP
  // Rate limiter for password reset (separate from login)
  let resetAttempts = 0;
  let resetLockoutUntil = 0;

  app.post('/reset-password', async (req) => {
    const { devicePubkey: rpDevicePubkey, deviceNonce, deviceExpiresAt, deviceSignature, totpCode, newPassword } = req.body as {
      devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
      totpCode?: string; newPassword?: string;
    };

    // Rate limiting (defense-in-depth — enclave also rate-limits TOTP)
    const now = Date.now();
    if (now < resetLockoutUntil) {
      const remaining = Math.ceil((resetLockoutUntil - now) / 1000);
      return { error: `Too many attempts. Try again in ${remaining}s` };
    }

    // Input validation
    if (!totpCode || typeof totpCode !== 'string' || !/^\d{6}$/.test(totpCode)) {
      return { error: 'Valid 6-digit authenticator code required' };
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return { error: 'New password must be at least 8 characters' };
    }
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }

    // Fail closed: TOTP must be configured (prevents open reset when enclave has no secret)
    try {
      const enclaveStatus = await enclaveSigner.getStatus();
      if (!enclaveStatus.totpConfigured) {
        return { error: 'TOTP not configured — password reset unavailable', code: 'TOTP_REQUIRED' };
      }
    } catch {
      return { error: 'Cannot verify enclave status', code: 'ENCLAVE_ERROR' };
    }

    // Verify trusted devices exist (zero devices = fail closed)
    let hasDevices = false;
    try { hasDevices = (await enclaveSigner.listTrustedDevices()).length > 0; } catch {
      return { error: 'Cannot verify device trust — try again', code: 'ENCLAVE_ERROR' };
    }
    if (!hasDevices) {
      return { error: 'No trusted devices configured — password reset unavailable', code: 'NO_TRUSTED_DEVICES' };
    }
    // Require device signature fields (enclave's unsealDek does full v2 verification)
    if (!rpDevicePubkey || !deviceNonce || !deviceExpiresAt || !deviceSignature) {
      return { error: 'Trusted device verification required', code: 'DEVICE_NOT_TRUSTED' };
    }
    // Consume nonce with password_reset action (matches challenge purpose)
    if (!consumeNonce(deviceNonce, rpDevicePubkey, 'password_reset')) {
      return { error: 'Invalid or expired device challenge — request a new one' };
    }
    // NOTE: Device v2 signature + TOTP are both verified inside the enclave's unsealDek handler.
    // No agent-side pre-check — the enclave is the trust boundary.

    // Update password using DEK recovery (v2 only — no v1 fallback).
    try {
      const { isV2Encryption, getEnclaveSealedDek, resetPasswordWithDek } = await import('../config/store.js');

      if (isV2Encryption() && getEnclaveSealedDek() && enclaveSigner) {
        // v2: use enclave to unseal DEK → re-wrap with new password (works even when locked!)
        const sealedDek = getEnclaveSealedDek()!;
        const result = await enclaveSigner.unsealDek({
          sealedDek,
          totpCode,
          devicePubkey: rpDevicePubkey!,
          deviceNonce: deviceNonce!,
          deviceExpiresAt: deviceExpiresAt!,
          deviceSignature: deviceSignature!,
        });
        resetPasswordWithDek(result.dekHex, newPassword);
        resetAttempts = 0;
        resetLockoutUntil = 0;
        console.log('[auth] Password reset via DEK recovery — all data preserved');
        return { success: true };
      }

      // No v1 fallback — require v2 DEK-based encryption for password reset
      return { error: 'Password recovery not enabled. Log in and start the agent once to complete the security migration.' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[auth] Password reset failed:', msg);
      if (msg.includes('STORE_LOCKED')) {
        return { error: 'Password recovery not enabled. Log in first to complete migration.' };
      }
      if (msg.includes('DEVICE_NOT_TRUSTED') || msg.includes('INVALID_DEVICE_SIGNATURE')) {
        resetAttempts++;
        if (resetAttempts >= 5) resetLockoutUntil = Date.now() + 300_000;
        return { error: 'Device not recognized', code: 'DEVICE_NOT_TRUSTED' };
      }
      if (msg.includes('DEVICE_EXPIRED')) {
        return { error: 'Device challenge expired — please try again' };
      }
      if (msg.includes('TOTP_FAILED')) {
        resetAttempts++;
        if (resetAttempts >= 5) resetLockoutUntil = Date.now() + 300_000;
        return { error: 'Invalid authenticator code' };
      }
      if (msg.includes('Rate limited')) return { error: msg };
      if (msg.includes('NOT_INITIALIZED')) {
        return { error: 'Enclave not initialized — start the agent first' };
      }
      if (msg.includes('INVALID_SEALED')) {
        return { error: 'Password recovery data corrupted — contact support' };
      }
      return { error: 'Failed to update password' };
    }
  });

  // Pillar 8: Request TOTP reprovision (lost phone)
  // ===== TOTP Reprovision via RIFT Cosign (recovery codes removed) =====
  // Pending reprovision state (agent-side, for tracking requestId + approvalId)
  let pendingReprovisionRequest: { requestId: string; approvalId: string; devicePubkey: string; expiresAt: number } | null = null;
  // Post-confirmation finalize state: enclave confirmed but snapshot not yet saved
  // Finalize marker persisted to disk so snapshot retry survives agent restart
  const { join } = await import('path');
  const { homedir } = await import('os');
  const configDir = process.env.RIFT_AGENT_CONFIG_DIR || join(homedir(), '.rift-agent');
  const FINALIZE_MARKER_PATH = join(configDir, 'reprovision-finalize.json');
  let pendingReprovisionFinalize: { approvalId: string } | null = null;
  // Restore from disk on startup
  try {
    const { existsSync: fExists, readFileSync: fRead } = await import('fs');
    if (fExists(FINALIZE_MARKER_PATH)) {
      const data = JSON.parse(fRead(FINALIZE_MARKER_PATH, 'utf-8'));
      if (data?.approvalId) {
        pendingReprovisionFinalize = { approvalId: data.approvalId };
        console.log('[reprovision] Restored finalize marker from disk — snapshot retry pending');
      }
    }
  } catch { /* no marker */ }

  function persistFinalizeMarker(marker: { approvalId: string } | null) {
    try {
      if (marker) {
        writeFileSync(FINALIZE_MARKER_PATH, JSON.stringify(marker), { mode: 0o600 });
      } else {
        try { unlinkSync(FINALIZE_MARKER_PATH); } catch { /* ok */ }
      }
    } catch { /* non-fatal */ }
  }

  // Step 1: Request TOTP reprovision — verify device, send email OTP, create cosign request
  app.post('/request-totp-reprovision', async (req) => {
    if (!enclaveSigner) {
      return { error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' };
    }
    const { email, devicePubkey: rpDevicePubkey, deviceNonce, deviceExpiresAt: rpDeviceExpiresAt, deviceSignature } = req.body as {
      email?: string; devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
    };

    if (!rpDevicePubkey || !deviceNonce || !rpDeviceExpiresAt || !deviceSignature) {
      return { error: 'Trusted device required', code: 'DEVICE_NOT_TRUSTED' };
    }

    // Verify trusted device BEFORE sending email or creating cosign (prevents spam)
    try {
      const dr = await enclaveSigner.checkTrustedDevice(rpDevicePubkey, deviceNonce, rpDeviceExpiresAt, deviceSignature);
      if (!dr.trusted) return { error: 'Device not recognized', code: 'DEVICE_NOT_TRUSTED' };
    } catch {
      return { error: 'Device verification failed', code: 'DEVICE_NOT_TRUSTED' };
    }
    // Consume nonce with totp_reprovision_request action
    if (!consumeNonce(deviceNonce, rpDevicePubkey, 'totp_reprovision_request')) {
      return { error: 'Invalid or expired device challenge' };
    }

    // Verify email matches enclave email config (no enumeration — same response for wrong email)
    let emailMatch = false;
    try {
      const emailConfig = await enclaveSigner.getEmailConfig();
      if (emailConfig.merchantEmail && email) {
        emailMatch = emailConfig.merchantEmail.toLowerCase() === email.trim().toLowerCase();
      }
    } catch { /* email config not set */ }

    if (!emailMatch) {
      // No-enumeration: fake response with artificial delay
      await new Promise(r => setTimeout(r, 500));
      return {
        success: true,
        requestId: crypto.randomBytes(32).toString('hex'),
        approvalId: crypto.randomBytes(16).toString('hex'),
        expiresAt: Date.now() + 30 * 60 * 1000,
        message: 'If this email matches your account, a verification code has been sent.',
      };
    }

    // Generate requestId
    const requestId = crypto.randomBytes(32).toString('hex');
    const expiresAt = Math.floor(Date.now() / 1000) + 30 * 60; // 30min unix seconds

    // Generate email OTP bound to (purpose + device + requestId)
    try {
      const otpResult = await enclaveSigner.generateEmailOtp('totp_reprovision', rpDevicePubkey, requestId);
      // Send email
      const sendConfig = await getEmailSendingConfig();
      if (sendConfig) {
        try {
          const { Resend } = await import('resend');
          const resend = new Resend(sendConfig.resendApiKey);
          await resend.emails.send({
            from: sendConfig.fromAddress,
            to: sendConfig.merchantEmail,
            subject: 'DeFi Tracker — TOTP Recovery',
            html: `<p>You requested to reset your authenticator.</p>
              <p><strong>Your verification code:</strong> <code style="font-size:24px;letter-spacing:4px">${otpResult.otp}</code></p>
              <p>This code expires in 5 minutes. You will also need to approve this in your RIFT dashboard.</p>`,
          });
        } catch (emailErr) {
          console.error('[reprovision] Failed to send email:', emailErr instanceof Error ? emailErr.message : emailErr);
          return { error: 'Failed to send verification email. Check notification settings.' };
        }
      } else {
        return { error: 'Email not configured. Set up notifications first.' };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('RATE_LIMITED')) return { error: 'Too many attempts. Try again later.' };
      return { error: 'Failed to send verification code' };
    }

    // Request cosign from RIFT with bound params
    const emailHash = crypto.createHash('sha256').update(email!.trim().toLowerCase()).digest('hex');
    const devicePubkeyHash = crypto.createHash('sha256').update(rpDevicePubkey).digest('hex');
    const apiCfg = getApiConfig();
    if (!apiCfg.key || !apiCfg.url) {
      return { error: 'RIFT API not configured' };
    }
    const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
    try {
      const cosignResult = await apiClient.requestCosign({
        action: 'totp_reprovision',
        params: { requestId, emailHash, devicePubkeyHash, expiresAt },
        configVersion: (await enclaveSigner.getStatus()).configVersion,
      });
      pendingReprovisionRequest = { requestId, approvalId: cosignResult.approvalId, devicePubkey: rpDevicePubkey, expiresAt };
      return {
        success: true,
        requestId,
        approvalId: cosignResult.approvalId,
        expiresAt: expiresAt * 1000, // ms for client
        message: 'If this email matches your account, a verification code has been sent.',
      };
    } catch (err) {
      // Surface the real RIFT error so users aren't stuck guessing. Most common
      // failure here is "Co-signer not enabled for this merchant" — happens after
      // a RIFT password reset wipes cosign state. User fix: re-enable cosign on
      // RIFT dashboard → Settings → DeFi Settings.
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[reprovision] Cosign request failed:', msg);
      if (msg.includes('Co-signer not enabled')) {
        return { error: 'Co-signer is not enabled on your RIFT account. Open RIFT → Settings → DeFi Settings and re-enable Co-signer, then try again.' };
      }
      return { error: `Failed to create approval request: ${msg}` };
    }
  });

  // Step 2: Complete TOTP reprovision — verify OTP + cosign + device, create pending TOTP
  app.post('/reprovision-totp', async (req, reply) => {
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });
    }
    const { emailOtp, requestId, approvalId, devicePubkey: rpDevicePubkey, deviceNonce, deviceExpiresAt: rpDeviceExpiresAt, deviceSignature } = req.body as {
      emailOtp?: string; requestId?: string; approvalId?: string;
      devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
    };
    if (!emailOtp || !requestId || !approvalId || !rpDevicePubkey || !deviceNonce || !rpDeviceExpiresAt || !deviceSignature) {
      return reply.code(400).send({ error: 'Missing required fields' });
    }

    // Get approved cosign from RIFT
    const apiCfg = getApiConfig();
    if (!apiCfg.key || !apiCfg.url) {
      return reply.code(503).send({ error: 'RIFT API not configured' });
    }
    const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
    let riftSignature = '';
    let approvalParams: Record<string, unknown> = {};
    let approvalConfigVersion: number | undefined;
    try {
      const approvals = await apiClient.pollCosignApprovals();
      const approval = approvals.approvals.find(a => a.id === approvalId && a.action === 'totp_reprovision');
      if (!approval) {
        return reply.code(400).send({ error: 'Approval not yet granted — approve in RIFT dashboard first' });
      }
      riftSignature = approval.signature || '';
      approvalParams = (approval as unknown as { params?: Record<string, unknown> }).params || {};
      approvalConfigVersion = (approval as unknown as { configVersion?: number }).configVersion;
      // Do NOT ACK yet — ACK only after enclave accepts
    } catch {
      return reply.code(400).send({ error: 'Failed to retrieve RIFT approval' });
    }

    // Validate ALL signed approval params match request exactly (fail early before enclave)
    if (!riftSignature) {
      return reply.code(400).send({ error: 'Empty RIFT signature — approval invalid' });
    }
    if (typeof approvalParams.expiresAt !== 'number') {
      return reply.code(400).send({ error: 'Approval missing expiresAt' });
    }
    if (approvalParams.requestId !== requestId) {
      return reply.code(400).send({ error: 'Approval requestId mismatch' });
    }
    const expectedDeviceHash = crypto.createHash('sha256').update(rpDevicePubkey).digest('hex');
    if (approvalParams.devicePubkeyHash !== expectedDeviceHash) {
      return reply.code(400).send({ error: 'Approval device mismatch' });
    }
    if (typeof approvalParams.emailHash !== 'string') {
      return reply.code(400).send({ error: 'Approval missing emailHash' });
    }
    if (typeof approvalConfigVersion !== 'number') {
      return reply.code(400).send({ error: 'Approval missing configVersion' });
    }
    const signedExpiresAt = approvalParams.expiresAt as number;

    // Call enclave with all bound params — use approval's configVersion (not current)
    try {
      const result = await enclaveSigner.reprovisionTotp({
        emailOtp,
        riftSignature,
        approvalId,
        configVersion: approvalConfigVersion,
        requestId,
        expiresAt: signedExpiresAt,
        devicePubkey: rpDevicePubkey,
        deviceNonce,
        deviceExpiresAt: rpDeviceExpiresAt,
        deviceSignature,
      });
      // Do NOT ACK yet — ACK after /confirm-totp-reprovision succeeds + snapshot persisted
      // Store approvalId for the confirmation step
      pendingReprovisionRequest = { requestId, approvalId, devicePubkey: rpDevicePubkey, expiresAt: signedExpiresAt };
      return { success: true, totpUri: result.totpUri, pending: result.pending };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[reprovision] Failed:', msg);
      return reply.code(400).send({ error: 'TOTP reprovision failed. Please restart the recovery flow.' });
    }
  });

  // Step 3: Confirm TOTP reprovision — user enters first code from new authenticator
  // Also handles retry: if enclave already confirmed but snapshot failed, skip enclave call and retry persistence.
  app.post('/confirm-totp-reprovision', async (req, reply) => {
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });
    }

    // Idempotent retry: if enclave already confirmed but snapshot failed, retry persistence only
    if (pendingReprovisionFinalize) {
      try {
        const snap = await enclaveSigner.getSnapshot();
        setEnclaveSnapshot(snap.data);
      } catch (snapErr) {
        console.error('[reprovision] CRITICAL: snapshot retry failed:', snapErr);
        return reply.code(500).send({ error: 'State persistence failed again. Do not restart. Contact support.' });
      }
      // Snapshot saved — ACK RIFT
      const apiCfg = getApiConfig();
      if (apiCfg.key && apiCfg.url && pendingReprovisionFinalize.approvalId) {
        const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
        await apiClient.ackCosignApproval(pendingReprovisionFinalize.approvalId).catch(e => {
          console.warn('[reprovision] RIFT ACK failed (non-fatal, will retry on next poll):', e instanceof Error ? e.message : e);
        });
      }
      pendingReprovisionFinalize = null;
      persistFinalizeMarker(null);
      pendingReprovisionRequest = null;
      setTotpSetupAcknowledged(true);
      syncTwoFactorEnabledFlag(true);
      console.log('[reprovision] Snapshot retry succeeded — RIFT acked');
      return { success: true };
    }

    const { totpCode } = req.body as { totpCode?: string };
    if (!totpCode || !/^\d{6}$/.test(totpCode)) {
      return reply.code(400).send({ error: 'Valid 6-digit code required' });
    }
    try {
      await enclaveSigner.confirmTotpReprovision(totpCode);

      // Enclave confirmed — persist finalize marker BEFORE snapshot attempt (survives restart)
      const finalizeApprovalId = pendingReprovisionRequest?.approvalId || '';
      pendingReprovisionFinalize = { approvalId: finalizeApprovalId };
      persistFinalizeMarker(pendingReprovisionFinalize);

      // Persist snapshot — MUST succeed before ACK or success response.
      try {
        const snap = await enclaveSigner.getSnapshot();
        setEnclaveSnapshot(snap.data);
      } catch (snapErr) {
        console.error('[reprovision] CRITICAL: snapshot save failed after TOTP activation:', snapErr);
        // pendingReprovisionFinalize stays set — retry will skip enclave call
        return reply.code(500).send({
          error: 'New authenticator is active but state was not persisted. Do not restart. Retry this step.',
        });
      }

      // Snapshot saved — ACK RIFT
      if (finalizeApprovalId) {
        const apiCfg = getApiConfig();
        if (apiCfg.key && apiCfg.url) {
          const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
          await apiClient.ackCosignApproval(finalizeApprovalId).catch(e => {
            console.warn('[reprovision] RIFT ACK failed (non-fatal):', e instanceof Error ? e.message : e);
          });
        }
      }
      pendingReprovisionFinalize = null;
      persistFinalizeMarker(null);
      pendingReprovisionRequest = null;

      // User just proved they have a working TOTP — mark setup as acknowledged.
      // This lifts the server-side 2FA gate for dashboard access.
      setTotpSetupAcknowledged(true);
      syncTwoFactorEnabledFlag(true);

      console.log('[reprovision] TOTP reprovision confirmed — new secret active, snapshot saved, RIFT acked');
      return { success: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('EXPIRED') || msg.includes('MAX_ATTEMPTS') || msg.includes('NO_PENDING')) {
        return reply.code(400).send({ error: 'Recovery session expired. Please restart.' });
      }
      return reply.code(400).send({ error: 'Invalid code. Try again.' });
    }
  });

  app.post('/reauth-sensitive', async (req) => {
    // Pillar 8: sensitive operations unavailable in INERT mode
    if (!isActivated()) {
      return { error: 'Agent not activated — enter TOTP via Activate first', code: 'NOT_ACTIVATED' };
    }
    const { password, code } = req.body as { password: string; code?: string };

    // Share lockout with /auth and /unlock — prevents password brute-force
    const now = Date.now();
    if (now < lockoutUntil) {
      const remainingSeconds = Math.ceil((lockoutUntil - now) / 1000);
      return { error: `Too many failed attempts. Try again in ${remainingSeconds}s.` };
    }
    if (!verifyPassword(password)) {
      failedAttempts++;
      const lockoutDuration = getLockoutSeconds();
      if (lockoutDuration > 0) {
        lockoutUntil = Date.now() + lockoutDuration * 1000;
        return { error: `Incorrect password. Too many failed attempts. Try again in ${lockoutDuration}s.` };
      }
      return { error: 'Incorrect password' };
    }

    // Check if enclave has TOTP — only require 2FA code if it does
    let enclTotpConfigured = false;
    if (enclaveSigner) {
      try {
        const enclSt = await enclaveSigner.getStatus();
        enclTotpConfigured = enclSt.totpConfigured;
      } catch {
        // Fail closed — can't verify TOTP status, block reauth
        return { error: 'Cannot verify enclave status — try again', code: 'ENCLAVE_ERROR' };
      }
    }

    if (enclTotpConfigured) {
      // Enclave has TOTP — require 2FA code
      if (!code) {
        return { error: '2FA code required', code: 'TWO_FACTOR_REQUIRED' };
      }
      const totpResult = await enclaveSigner!.verifyTotp(code, 'reauth_sensitive');
      if (!totpResult.valid) {
        return { error: 'Invalid authentication code' };
      }
    } else if (enclaveSigner) {
      // Pillar 8: enclave connected but no TOTP — fail closed (TOTP is generated during seed import,
      // if it's missing then setup isn't complete)
      return { error: 'TOTP not configured. Complete agent setup first (start the agent to import seed).', code: 'TWO_FACTOR_REQUIRED' };
    } else {
      // Enclave not connected — fail closed for sensitive operations.
      // Read-only dashboard access is allowed via /auth, but sensitive
      // reauth requires the enclave to be running.
      return { error: 'Enclave not connected. Start the agent to perform sensitive operations.', code: 'ENCLAVE_REQUIRED' };
    }

    resetAutoLockTimer();
    const authToken = req.headers.authorization?.substring(7);
    if (authToken) grantSensitiveAuth(authToken);
    const expiry = authToken ? sensitiveAuthByToken.get(authToken) : undefined;
    return { success: true, expiresAt: expiry ? new Date(expiry).toISOString() : null };
  });

  // Legacy 2FA endpoints removed — TOTP managed via RIFT dashboard + enclave provisioning.
  // /begin-2fa, /confirm-2fa, /disable-2fa are no longer needed.

  // ===== RIFT Co-Sign =====

  /** Create an API client on demand (picks up current config). */
  function makeApiClient(): RiftApiClient | null {
    const cfg = getApiConfig();
    if (!cfg.url || !cfg.key) return null;
    return new RiftApiClient(cfg.url, cfg.key, INSTANCE_ID);
  }

  /**
   * Check if RIFT co-sign is enabled for this merchant.
   * Fail-closed: returns 'error' on any network failure — no stale cache.
   * Every sensitive operation does a live check.
   */
  async function requireCosignCheck(): Promise<'enabled' | 'disabled' | 'error'> {
    const client = makeApiClient();
    if (!client) return 'error';
    try {
      const cfg = await client.getCosignConfig();
      return cfg.enabled ? 'enabled' : 'disabled';
    } catch {
      return 'error'; // ALWAYS fail closed on network error
    }
  }

  /**
   * Cosign gate for sensitive endpoints — ALWAYS requires cosign, no password fallback.
   * Auto-creates an approval request and returns 202.
   * A root attacker cannot bypass this because the enclave requires a valid RIFT signature.
   */
  /**
   * After exchange config is saved (cosign #1), create deposit addresses via
   * enclave HMAC and trigger a second cosign request to lock them in the allowlist.
   * The merchant approves the addresses in the RIFT dashboard.
   */
  async function createAndRegisterDepositAddresses(
    providerId: string,
    signer: import('../enclave/enclave-signer').EnclaveSigner,
    currentConfigVersion: number,
  ): Promise<void> {
    const config = getExchangeConfig(providerId);
    if (!config || !config.apiKey) {
      console.warn('[cosign] Cannot create deposit addresses — exchange config not found');
      return;
    }

    // Supported asset/network pairs for deposit address creation
    const pairs = [
      { asset: 'USDT', network: 'ETHEREUM' },
      { asset: 'USDT', network: 'POLYGON' },
      { asset: 'USDC', network: 'ETHEREUM' },
      { asset: 'USDC', network: 'POLYGON' },
      { asset: 'ETH', network: 'ETHEREUM' },
      { asset: 'MATIC', network: 'POLYGON' },
      // TRON pairs — skip if not supported
      { asset: 'USDT', network: 'TRON' },
      { asset: 'USDC', network: 'TRON' },
      { asset: 'TRX', network: 'TRON' },
    ];

    console.log(`[cosign] Creating deposit addresses for ${providerId} via enclave HMAC...`);

    // Create WhiteBIT client with enclave HMAC
    const { WhiteBitAgentClient } = await import('../vasp/whitebit-client');
    const exchangeClient = new WhiteBitAgentClient({
      apiBaseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      payoutProfileId: config.payoutProfileId,
      enclaveSigner: signer,
    });

    // Create deposit addresses for each pair
    const depositAddresses: Record<string, string> = {};
    for (const { asset, network } of pairs) {
      try {
        const result = await exchangeClient.createDepositAddress(asset, network);
        if (result?.address) {
          const key = `${asset}:${network}`;
          depositAddresses[key] = result.address;
          console.log(`[cosign]   ${key}: ${result.address}`);
        }
      } catch (err) {
        // Skip unsupported pairs silently
        console.warn(`[cosign]   ${asset}:${network} — skipped: ${err instanceof Error ? err.message : 'error'}`);
      }
    }

    if (Object.keys(depositAddresses).length === 0) {
      console.warn('[cosign] No deposit addresses created — skipping registration');
      return;
    }

    console.log(`[cosign] Created ${Object.keys(depositAddresses).length} addresses (exchange + gas), sending cosign request...`);

    // Send cosign request for register_deposit_addresses
    const apiClient = makeApiClient();
    if (!apiClient) {
      console.error('[cosign] Cannot register deposit addresses — API client not configured');
      return;
    }

    try {
      const enclaveStatus = await signer.getStatus();
      const result = await apiClient.requestCosign({
        action: 'register_deposit_addresses',
        params: { providerId, addresses: depositAddresses },
        configVersion: enclaveStatus.configVersion,
      });
      console.log(`[cosign] Deposit address registration approval created: ${result.approvalId}`);
      console.log('[cosign] Merchant must approve in RIFT dashboard, then apply in Security → Co-Sign Approvals');
    } catch (err) {
      console.error('[cosign] Failed to create deposit address registration approval:', err instanceof Error ? err.message : err);
    }
  }

  async function cosignGate(
    reply: FastifyReply,
    action: string,
    params: unknown,
  ): Promise<void> {
    const cosign = await requireCosignCheck();
    if (cosign === 'error') {
      reply.code(503).send({
        error: 'Cannot verify co-sign status. Ensure RIFT server is reachable.',
        code: 'COSIGN_CHECK_FAILED',
      });
      return;
    }
    if (cosign === 'disabled') {
      reply.code(403).send({
        error: 'Co-sign must be enabled for this operation. Enable co-sign in the RIFT dashboard first.',
        code: 'COSIGN_NOT_ENABLED',
      });
      return;
    }
    // cosign === 'enabled'
    // Check enclaveSigner exists (set during /start), not isConnected —
    // the vsock client auto-reconnects on each request if the socket closed.
    if (!enclaveSigner) {
      reply.code(503).send({
        error: 'Co-sign is enabled but enclave is not connected. Start the agent first.',
        code: 'ENCLAVE_NOT_CONNECTED',
      });
      return;
    }

    // Auto-create approval request
    const client = makeApiClient()!;
    try {
      const enclaveStatus = await enclaveSigner.getStatus();

      // For exchange config, compute hash-commitment before sending to RIFT.
      // CRITICAL: store the canonical JSON string — enclave hashes this exact string,
      // never re-serializes. This guarantees both sides hash identical bytes.
      let cosignParams = params;
      if (action === 'update_exchange_config') {
        const fullConfig = params as Record<string, unknown>;
        const canonicalJson = JSON.stringify(fullConfig);
        const configHash = crypto.createHash('sha256').update(canonicalJson).digest('hex');
        cosignParams = {
          providerId: fullConfig.providerId,
          apiBaseUrl: fullConfig.apiBaseUrl,
          configHash,
        };
        // Store canonical JSON string (not object) — sent to enclave as-is for hash verification
        pendingCosignPayloads.set(`temp:${configHash}`, { data: { fullConfig, canonicalJson }, createdAt: Date.now() });
      }

      const result = await client.requestCosign({
        action,
        params: cosignParams,
        configVersion: enclaveStatus.configVersion,
      });

      // Map pending payload from temp key to approvalId
      if (action === 'update_exchange_config' && result.approvalId) {
        const tempKey = `temp:${(cosignParams as Record<string, unknown>).configHash}`;
        const stored = pendingCosignPayloads.get(tempKey);
        if (stored) {
          pendingCosignPayloads.delete(tempKey);
          pendingCosignPayloads.set(result.approvalId, stored);
        }
      }

      console.log(`[cosign] Auto-created approval: ${result.approvalId} for ${action}`);
      reply.code(202).send({
        approvalPending: true,
        approvalId: result.approvalId,
        action,
        message: result.message || 'Approval requested. Approve in the RIFT dashboard, then apply here.',
        code: 'COSIGN_APPROVAL_CREATED',
      });
    } catch (err) {
      reply.code(502).send({
        error: `Failed to create co-sign approval: ${err instanceof Error ? err.message : 'Unknown error'}`,
        code: 'COSIGN_REQUEST_FAILED',
      });
    }
  }

  app.get('/cosign-status', async () => {
    const client = makeApiClient();
    if (!client) return { error: 'Agent not configured' };
    try {
      return await client.getCosignConfig();
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to fetch co-sign status' };
    }
  });

  /**
   * Step 1: Request a RIFT co-signature for an enclave config change.
   * Creates a PENDING approval — merchant must approve in RIFT dashboard.
   * Body: { action, params, configVersion }
   */
  app.post('/cosign-request', async (req, reply) => {
    // No sensitive-auth gate (2026-06-12 relaxation): creating a pending
    // approval is harmless on its own — RIFT owner 2FA + enclave TOTP
    // still gate the apply.

    const client = makeApiClient();
    if (!client) return { error: 'Agent not configured' };

    const { action, params, configVersion } = req.body as {
      action: string;
      params: unknown;
      configVersion: number;
    };

    if (!action || configVersion === undefined) {
      return { error: 'action and configVersion required' };
    }

    // For exchange config, compute hash-commitment (store full config locally, send only non-secret params to RIFT)
    let cosignParams = params;
    if (action === 'update_exchange_config') {
      const fullConfig = params as Record<string, unknown>;
      const canonicalJson = JSON.stringify(fullConfig);
      const configHash = crypto.createHash('sha256').update(canonicalJson).digest('hex');
      cosignParams = {
        providerId: fullConfig.providerId,
        apiBaseUrl: fullConfig.apiBaseUrl,
        configHash,
      };
      pendingCosignPayloads.set(`temp:${configHash}`, { data: { fullConfig, canonicalJson }, createdAt: Date.now() });
    }

    try {
      const result = await client.requestCosign({ action, params: cosignParams, configVersion });
      console.log(`[cosign] Approval requested: ${result.approvalId} (${result.status})`);

      // Map pending payload from temp key to approvalId key
      if (action === 'update_exchange_config' && result.approvalId) {
        const tempKey = `temp:${(cosignParams as Record<string, unknown>).configHash}`;
        const stored = pendingCosignPayloads.get(tempKey);
        if (stored) {
          pendingCosignPayloads.delete(tempKey);
          pendingCosignPayloads.set(result.approvalId, stored);
        }
      }

      return result;
    } catch (err) {
      return { error: `RIFT co-sign request failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  /**
   * Step 2: Apply an approved co-sign to the enclave.
   *
   * Body: { approvalId, totpCode }
   *
   * Protocol inside the enclave:
   *   Phase 1: queue the config change (enclave stores it as pending)
   *   Phase 2: apply the queued change (flips it live)
   *
   * Both phases are called with the SAME TOTP code — the user types one
   * code on the browser form, the agent submits it twice back-to-back.
   * The enclave's replay-protection is by `approvalId + phase`, not by
   * TOTP-code uniqueness. (This is intentional; the old design asked the
   * user for two separate codes ~30s apart, which added friction with no
   * security gain. Comments and API field names throughout kept the
   * "two codes" wording for a while afterward — this commit cleans that
   * up.)
   */
  app.post('/cosign-apply', async (req) => {
    // No requireSensitiveAuthGate(req) — cosign-apply already requires RIFT Ed25519 signature
    // + enclave TOTP code, which is strictly stronger than a local password.

    // Pillar 8: block cosign operations in INERT mode
    if (!isActivated()) {
      return { error: 'Agent not activated — enter TOTP via Activate first', code: 'NOT_ACTIVATED' };
    }

    const client = makeApiClient();
    if (!client) return { error: 'Agent not configured' };
    if (!enclaveSigner) return { error: 'Enclave not connected. Start the agent first.' };

    // RIFT 2FA gate — must be enabled for cosign operations (fail closed)
    try {
      const riftStatus = await client.getStatus();
      const riftTfa = !!(riftStatus.merchant as Record<string, unknown> | undefined)?.twoFactorEnabled;
      if (!riftTfa) {
        return { error: 'RIFT 2FA is required for cosign operations. Enable it in your RIFT dashboard.', code: 'RIFT_TWO_FACTOR_REQUIRED' };
      }
    } catch {
      return { error: 'Cannot verify RIFT 2FA status. Ensure RIFT server is reachable.', code: 'RIFT_UNREACHABLE' };
    }

    const { approvalId, totpCode } = req.body as {
      approvalId: string;
      totpCode?: string;
    };

    if (!approvalId || !totpCode) {
      return { error: 'approvalId and totpCode required' };
    }

    // Prevent concurrent apply on the same approval
    if (cosignApplyInProgress.has(approvalId)) {
      return { error: 'This approval is already being applied. Please wait.' };
    }
    cosignApplyInProgress.add(approvalId);

    try {
    // Fetch approved approvals
    let approval: { id: string; action: string; params: Record<string, unknown>; configVersion: number; signature?: string; expiresAt?: string; message?: string } | undefined;
    try {
      const resp = await client.pollCosignApprovals();
      approval = resp.approvals.find(a => a.id === approvalId);
    } catch (err) {
      return { error: 'Failed to fetch approvals. Check RIFT server connection.' };
    }

    if (!approval || !approval.signature) {
      return { error: 'Approval not found or not yet approved' };
    }

    // Check expiration — reject stale approvals
    if (approval.expiresAt && new Date(approval.expiresAt).getTime() < Date.now()) {
      return { error: 'Approval has expired. Request a new one.' };
    }

    // authorize_refund is NOT a config change. The enclave verifies it during
    // sign_refund (consumed via the Refunds page), so there is nothing to
    // queue/apply to the enclave config here — the phase 1/2 path below would
    // fail with "Unknown config action". The approval is already RIFT-signed
    // (checked above), so it's ready. Return success WITHOUT acking it — the
    // refund execution consumes/acks the signature.
    if (approval.action === 'authorize_refund') {
      console.log(`[cosign] authorize_refund ${approval.id} RIFT-signed and ready — no enclave apply needed`);
      return {
        success: true,
        message: 'Refund authorized. Execute it from the Refunds page with your authenticator code.',
      };
    }

    // Special handling for reset_wallet: server reset MUST succeed BEFORE enclave clear
    if (approval.action === 'reset_wallet') {
      const apiClient = new RiftApiClient(getApiConfig().url, getApiConfig().key, INSTANCE_ID);
      const results: Array<{ network: string; success: boolean; error?: string }> = [];
      for (const network of ['ETHEREUM', 'POLYGON', 'TRON']) {
        try {
          await apiClient.resetWallet(network);
          results.push({ network, success: true });
        } catch (err) {
          const errStr = String(err);
          if (errStr.includes('404') || errStr.includes('No wallet found')) {
            results.push({ network, success: true });
          } else {
            results.push({ network, success: false, error: errStr });
          }
        }
      }
      if (!results.every(r => r.success)) {
        const failedNetworks = results.filter(r => !r.success).map(r => r.network);
        console.error('[cosign] Server reset failed for:', results.filter(r => !r.success));
        return { error: `Server reset partially failed for ${failedNetworks.join(', ')} — enclave and local state preserved.` };
      }
      // Server reset succeeded — proceed to enclave clear (phases 1+2 below)
    }

    // Prepare enclave params — for exchange config, inject canonical JSON string for hash verification
    let enclaveParams: Record<string, unknown> = approval.params;
    if (approval.action === 'update_exchange_config') {
      const pendingEntry = pendingCosignPayloads.get(approvalId);
      const pending = pendingEntry?.data as { fullConfig: unknown; canonicalJson: string } | undefined;
      if (!pending) {
        return { error: 'Pending exchange config not found. Re-save the config to start a new approval.' };
      }
      // Re-verify hash commitment: ensure the stored canonical JSON matches what RIFT signed
      const expectedHash = (approval.params as Record<string, unknown>).configHash as string;
      if (expectedHash) {
        const recomputedHash = crypto.createHash('sha256').update(pending.canonicalJson).digest('hex');
        if (recomputedHash !== expectedHash) {
          pendingCosignPayloads.delete(approvalId);
          return { error: 'Exchange config hash mismatch — pending payload may have been tampered with.' };
        }
      }
      // Send the canonical JSON STRING to enclave — it hashes this directly, never re-serializes
      enclaveParams = { ...approval.params, fullConfigJson: pending.canonicalJson };
    }

    // Phase 1: queue the config change in the enclave
    try {
      await enclaveSigner.updateConfig({
        phase: 1,
        action: approval.action,
        params: enclaveParams,
        totpCode,
        riftSignature: approval.signature,
        approvalId: approval.id,
        configVersion: approval.configVersion,
      });
      console.log(`[cosign] Phase 1 queued: ${approval.action}`);
    } catch (err) {
      console.error('[cosign] Enclave phase 1 failed:', err instanceof Error ? err.message : err);
      return { error: 'Enclave phase 1 failed. Check TOTP code and try again.' };
    }

    // Phase 2: apply the queued change with the SAME TOTP code — replay
    // protection inside the enclave is keyed on (approvalId, phase), not
    // on TOTP-code uniqueness, so a fresh second code is not required.
    try {
      const result = await enclaveSigner.updateConfig({
        phase: 2,
        action: approval.action,
        params: enclaveParams,
        totpCode,
        riftSignature: approval.signature,
        approvalId: approval.id,
        configVersion: approval.configVersion,
      });

      console.log(`[cosign] Enclave phase 2 applied: ${approval.action}, new config version: ${result.version}`);

      // Post-apply side effects BEFORE ACK — if these fail, approval stays consumable for retry
      switch (approval.action) {
        case 'reset_wallet': {
          // Server reset already done above — now clear local state.
          poller?.stop();
          poller = null;
          // Clear mirrored devices from RIFT before clearing local state
          try {
            const apiCfg = getApiConfig();
            if (apiCfg.key && apiCfg.url && enclaveSigner) {
              const devices = await enclaveSigner.listTrustedDevices().catch(() => []);
              for (const d of devices) {
                await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
                  body: JSON.stringify({ action: 'remove', pubkey: d.pubkey }),
                  signal: AbortSignal.timeout(10_000),
                }).catch(() => {});
              }
              if (devices.length > 0) console.log(`[reset] Cleared ${devices.length} mirrored device(s) from RIFT`);
            }
          } catch { /* non-fatal */ }
          clearAllSettings(); // Also clears persisted cachedTotpUri
          cachedTotpUri = undefined;
          lock();
          agentState = 'SETUP';
          break;
        }
        case 'remove_trusted_device': {
          // Mirror revocation to RIFT
          const revokedPubkey = approval.params?.pubkey as string;
          if (revokedPubkey) {
            try {
              const apiCfg = getApiConfig();
              if (apiCfg.key && apiCfg.url) {
                await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
                  body: JSON.stringify({ action: 'remove', pubkey: revokedPubkey }),
                  signal: AbortSignal.timeout(10_000),
                });
                console.log(`[device] Revocation mirrored to RIFT: ${revokedPubkey.slice(0, 16)}...`);
              }
            } catch { /* non-fatal */ }
          }
          // Invalidate all sessions — the revoked device (and any other) must re-login.
          // Re-login requires a trusted device, so the revoked device will be blocked.
          invalidateAllSessions();
          break;
        }
        case 'update_exchange_config': {
          // Apply the full config from pending map
          const pendingPayloadEntry = pendingCosignPayloads.get(approvalId);
          const pendingPayload = pendingPayloadEntry?.data as { fullConfig: Record<string, unknown>; canonicalJson: string } | undefined;
          if (pendingPayload) {
            // Store locally WITHOUT apiSecret — secret is only in the enclave
            const localConfig = { ...pendingPayload.fullConfig as Record<string, unknown> };
            delete localConfig.apiSecret;
            // Cast through `unknown` rather than `any`: setExchangeConfig wants
            // the ExchangeConfig shape, and we know fullConfig matches at
            // runtime because the cosign payload is generated server-side
            // from the same shape. unknown→typed is the lint-clean idiom.
            setExchangeConfig(
              localConfig.providerId as string,
              localConfig as unknown as Parameters<typeof setExchangeConfig>[1],
            );
            pendingCosignPayloads.delete(approvalId);

            // Auto-trigger deposit address registration (cosign #2).
            // Creates addresses via enclave HMAC, then sends a new cosign request.
            // Runs async — doesn't block the cosign-apply response.
            const providerId = localConfig.providerId as string;
            getOrInitAllowlistStatus().delete(providerId); // stale until new addresses registered
            setProviderAllowlistStatus(getOrInitAllowlistStatus());
            if (enclaveSigner && providerId === 'whitebit') {
              createAndRegisterDepositAddresses(providerId, enclaveSigner, result.version).catch(err => {
                console.error('[cosign] Auto deposit address registration failed:', err instanceof Error ? err.message : err);
              });
            }
          }
          break;
        }
        case 'delete_exchange_config': {
          const providerId = approval.params?.providerId as string;
          if (providerId) {
            setExchangeConfig(providerId, null);
            getOrInitAllowlistStatus().delete(providerId);
            setProviderAllowlistStatus(getOrInitAllowlistStatus());
          }
          break;
        }
        case 'toggle_conversion': {
          const providerId = approval.params?.providerId as string;
          const enabled = approval.params?.enabled as boolean;
          if (providerId !== undefined) setConversionEnabled(providerId, !!enabled);
          break;
        }
        case 'set_policy': {
          // Enclave already applied — sync agent local store. approval.params
          // is the snake_case form we sent to the enclave; convert back to the
          // agent's camelCase TransferPolicy type before persisting locally.
          const p = (approval.params ?? {}) as Record<string, unknown>;
          setTransferPolicy({
            enabled: p.enabled as boolean,
            enforceDestinationAllowlist: p.enforce_destination_allowlist as boolean,
            perTxCaps: p.per_tx_caps as Record<string, string>,
            perDayCaps: p.per_day_caps as Record<string, string>,
          });
          break;
        }
        case 'add_fiat_beneficiary':
        case 'edit_fiat_beneficiary':
        case 'remove_fiat_beneficiary':
        case 'set_bank_transfer_enabled': {
          // Enclave applied the mutation; agent has no local mirror to update
          // (RIFT's MerchantBeneficiary table is the display source — it gets
          // mirrored from the cosign-approval params on the RIFT side, not
          // the agent side). Snapshot save below captures the new sealed state.
          const summary = approval.action === 'add_fiat_beneficiary'
            ? `id=${approval.params?.id} rail=${approval.params?.rail}`
            : approval.action === 'edit_fiat_beneficiary'
              ? `id=${approval.params?.id}`
              : approval.action === 'remove_fiat_beneficiary'
                ? `id=${approval.params?.id}`
                : `provider=${approval.params?.provider} enabled=${approval.params?.enabled}`;
          console.log(`[cosign] ${approval.action} applied: ${summary}`);
          break;
        }
        case 'register_deposit_addresses': {
          // Enclave already added addresses to allowlist and cleared stale flag.
          const addrCount = Object.keys(approval.params?.addresses ?? {}).length;
          const regProviderId = approval.params?.providerId as string;
          if (regProviderId) {
            getOrInitAllowlistStatus().add(regProviderId);
            setProviderAllowlistStatus(getOrInitAllowlistStatus());
          }
          console.log(`[cosign] Deposit addresses registered in enclave allowlist (${addrCount} addresses for ${regProviderId})`);
          break;
        }
      }

      // Save enclave snapshot after successful config change + side effects.
      // Skip for reset_wallet — enclave is wiped and signer is disconnected.
      if (approval.action !== 'reset_wallet' && enclaveSigner) {
        try {
          const snap = await enclaveSigner.getSnapshot();
          setEnclaveSnapshot(snap.data);
        } catch (snapErr) {
          console.warn('[cosign] Snapshot save failed (non-fatal):', snapErr instanceof Error ? snapErr.message : snapErr);
        }
      }

      // ACK LAST — only after all side effects complete. If side effects failed,
      // approval stays un-ACKed and can be retried on next cosign-apply.
      await client.ackCosignApproval(approvalId).catch(err => {
        console.warn(`[cosign] ACK failed (non-fatal):`, err instanceof Error ? err.message : err);
      });

      return { success: true, version: result.version, action: result.action };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[cosign] Enclave phase 2 failed:', errMsg);
      return { error: `Enclave phase 2 failed: ${errMsg}` };
    }
    } finally {
      cosignApplyInProgress.delete(approvalId);
    }
  });

  /**
   * Poll for pending approved cosign approvals.
   */
  app.get('/cosign-pending', async () => {
    const client = makeApiClient();
    if (!client) return { approvals: [] };
    try {
      return await client.pollCosignApprovals();
    } catch {
      return { approvals: [] };
    }
  });

  /**
   * Dismiss a stale/unwanted cosign approval by ACKing it on the RIFT server.
   * Safe: does not execute anything, just removes it from the pending list.
   */
  app.post('/cosign-dismiss/:id', async (req) => {
    const client = makeApiClient();
    if (!client) return { error: 'Agent not configured' };
    const { id } = req.params as { id: string };
    try {
      await client.ackCosignApproval(id, true); // dismiss = true → no email
      return { success: true };
    } catch (err) {
      return { error: `Failed to dismiss: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  // ===== Transfer Policy =====

  app.get('/transfer-policy', async () => getTransferPolicy());

  // Transfer policy — cosign-only, no password fallback.
  //
  // The enclave deserializes params as a full `TransferPolicy` Rust struct
  // (snake_case fields, all required). The web client sends camelCase and
  // may send only the fields the user changed. Merge with the current full
  // policy and convert camelCase → snake_case before sending to cosign so
  // the enclave's apply step doesn't fail with "missing field `enabled`".
  app.post('/transfer-policy', async (req, reply) => {
    // No sensitive-auth gate — cosign-request-only (see /exchange-config POST).
    const patch = req.body as Partial<ReturnType<typeof getTransferPolicy>>;
    const current = getTransferPolicy();
    const full = { ...current, ...patch };
    const enclaveParams = {
      enabled: full.enabled,
      enforce_destination_allowlist: full.enforceDestinationAllowlist,
      per_tx_caps: full.perTxCaps,
      per_day_caps: full.perDayCaps,
    };
    await cosignGate(reply, 'set_policy', enclaveParams);
  });

  // ─── Fiat beneficiary allowlist (Pillar 7) ─────────────────────────
  // All mutation endpoints are sensitive-gated (recent password+TOTP session)
  // AND route through cosignGate so the merchant approves in the RIFT
  // dashboard before the enclave applies. The body shape mirrors the
  // enclave's parse_beneficiary_params expectations — the agent does not
  // pre-validate because the enclave revalidates regardless (Pillar 4:
  // never trust upstream).

  /**
   * Read-only list of registered beneficiaries. IBAN comes back as last-4
   * only — the full IBAN never leaves the enclave once sealed. Used by the
   * DeFi Tracker UI to render the Bank Accounts table.
   *
   * No sensitive-gate here — list of last-4 IBAN values + nicknames is the
   * same data RIFT mirrors openly. Auth (logged-in session) is enough.
   */
  app.get('/beneficiaries', async () => {
    if (!enclaveSigner) {
      return { error: 'Enclave not connected. Start the agent first.', beneficiaries: [], bankTransferEnabled: {} };
    }
    const data = await enclaveSigner.listFiatBeneficiaries();
    // Enrich with the default-for-rail flag from RIFT's mirror. Defaults
    // live only on RIFT (per auto-IBAN plan: switching default is metadata,
    // not sealed state). Best-effort: if RIFT is unreachable we return the
    // enclave list with all defaults absent — UI just shows no stars.
    let defaults: Record<string, boolean> = {};
    const client = makeApiClient();
    if (client) {
      try {
        const r = await client.getBeneficiaryDefaults();
        defaults = r.defaults ?? {};
      } catch (err) {
        console.warn('[beneficiaries] failed to fetch defaults from RIFT:', err instanceof Error ? err.message : err);
      }
    }
    type EnclaveBeneficiary = (typeof data.beneficiaries)[number];
    const enriched = data.beneficiaries.map((b: EnclaveBeneficiary) => ({
      ...b,
      is_default_for_rail: !!defaults[b.id],
    }));
    return {
      beneficiaries: enriched,
      bankTransferEnabled: data.bank_transfer_enabled,
    };
  });

  /** Add a new IBAN to the enclave's sealed allowlist. */
  app.post('/beneficiaries', async (req, reply) => {
    // No sensitive-auth gate — cosign-request-only (see /exchange-config POST).
    const body = req.body as {
      id?: string;
      rail?: string;
      iban?: string;
      beneficiary_first?: string;
      beneficiary_last?: string;
      tin?: string;
      nickname?: string;
      daily_cap?: string;
      per_tx_cap?: string;
    };
    if (!body?.rail || !body?.iban) {
      return reply.code(400).send({ error: 'rail and iban are required' });
    }
    // Generate a stable id agent-side if the client didn't supply one. The
    // enclave validates length (1-64 chars) and rejects duplicates.
    const id = (body.id && body.id.trim()) || `fb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    await cosignGate(reply, 'add_fiat_beneficiary', {
      id,
      rail: body.rail,
      iban: body.iban,
      beneficiary_first: body.beneficiary_first ?? null,
      beneficiary_last: body.beneficiary_last ?? null,
      tin: body.tin ?? null,
      nickname: body.nickname ?? '',
      daily_cap: body.daily_cap ?? null,
      per_tx_cap: body.per_tx_cap ?? null,
    });
  });

  /**
   * Edit an existing beneficiary in place. The id is preserved across
   * the cosign-approved replacement so any RIFT-side pinned `targetBeneficiaryId`
   * automatically follows the edit (intentional — cosign IS the merchant's
   * "redirect" approval).
   *
   * For cosmetic-only edits (nickname, default-per-rail), the DeFi Tracker
   * UI should NOT call this — those live in agent local config + RIFT mirror
   * only and don't need cosign. (Future: separate /beneficiaries/:id/nickname
   * + /beneficiaries/:id/default endpoints.)
   */
  app.put('/beneficiaries/:id', async (req, reply) => {
    // No sensitive-auth gate — cosign-request-only (see /exchange-config POST).
    const { id } = req.params as { id: string };
    if (!id) return reply.code(400).send({ error: 'id required' });
    const body = req.body as {
      rail?: string;
      iban?: string;
      beneficiary_first?: string;
      beneficiary_last?: string;
      tin?: string;
      nickname?: string;
      daily_cap?: string;
      per_tx_cap?: string;
    };
    if (!body?.rail || !body?.iban) {
      return reply.code(400).send({ error: 'rail and iban are required' });
    }
    await cosignGate(reply, 'edit_fiat_beneficiary', {
      id,
      rail: body.rail,
      iban: body.iban,
      beneficiary_first: body.beneficiary_first ?? null,
      beneficiary_last: body.beneficiary_last ?? null,
      tin: body.tin ?? null,
      nickname: body.nickname ?? '',
      daily_cap: body.daily_cap ?? null,
      per_tx_cap: body.per_tx_cap ?? null,
    });
  });

  /**
   * Remove a beneficiary. Per the design, removal is failsafe (only stops a
   * transfer, never redirects) so the friction is lower than add/edit — at
   * the agent level still cosign-gated, but the RIFT-side UX can present it
   * as TOTP+device only. (The enclave doesn't distinguish — cosignGate
   * always builds an approval; the merchant just clicks fewer steps in the
   * RIFT dashboard.)
   */
  /**
   * Remove a fiat beneficiary — direct path, no cosign. Per the
   * auto-IBAN plan, removal is fail-safe (only stops a transfer,
   * never redirects); requiring full cosign here was over-friction.
   *
   * Auth tiers (both verified INSIDE the enclave — no agent-layer
   * reauth since the 2026-06-12 relaxation):
   *   - TOTP code (action-bound, replay-protected)
   *   - Trusted-device signature (v2 action-bound)
   *
   * The web client passes TOTP + device sig in the body; the agent
   * forwards to the enclave's `remove_beneficiary_direct` handler
   * which removes from the sealed allowlist atomically. After the
   * enclave-side remove succeeds the agent best-effort deletes the
   * RIFT mirror row (canonical state is the enclave's; mirror
   * cleanup is for the dashboard view only).
   */
  app.delete('/beneficiaries/:id', async (req, reply) => {
    // No sensitive-auth gate (2026-06-12 relaxation): removal is already
    // double-gated INSIDE the enclave (action-bound TOTP + trusted-device
    // signature) and is fail-safe — it can only stop a transfer.
    const { id } = req.params as { id: string };
    if (!id) return reply.code(400).send({ error: 'id required' });

    const body = req.body as {
      totpCode?: string;
      devicePubkey?: string;
      deviceNonce?: string;
      deviceExpiresAt?: number;
      deviceSignature?: string;
    };
    if (!body?.totpCode || !body?.devicePubkey || !body?.deviceNonce
        || typeof body?.deviceExpiresAt !== 'number' || !body?.deviceSignature) {
      return reply.code(400).send({
        error: 'totpCode + device auth fields required (devicePubkey, deviceNonce, deviceExpiresAt, deviceSignature)',
      });
    }

    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected. Start the agent first.' });
    }

    try {
      await enclaveSigner.removeBeneficiaryDirect({
        id,
        totpCode: body.totpCode,
        devicePubkey: body.devicePubkey,
        deviceNonce: body.deviceNonce,
        deviceExpiresAt: body.deviceExpiresAt,
        deviceSignature: body.deviceSignature,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(`[beneficiaries] remove failed for ${id}: ${msg}`);
      return reply.code(400).send({ error: `Remove failed: ${msg}` });
    }

    // Persist sealed state immediately. Without this the removal lives
    // only in enclave memory — an agent restart restores the last saved
    // snapshot and the beneficiary RESURRECTS (observed 2026-06-12 after
    // an update restart). The cosign path saves after apply; the direct
    // path must too.
    try {
      const snap = await enclaveSigner.getSnapshot();
      setEnclaveSnapshot(snap.data);
    } catch (snapErr) {
      console.warn(`[beneficiaries] Snapshot save after remove failed (non-fatal):`, snapErr instanceof Error ? snapErr.message : snapErr);
    }

    // Best-effort RIFT mirror cleanup. If RIFT is unreachable the
    // canonical (sealed) state still says the beneficiary is gone;
    // the mirror row is just stale until the next reconcile.
    const client = makeApiClient();
    if (client) {
      try {
        await client.removeBeneficiaryMirror(id);
      } catch (err) {
        console.warn(`[beneficiaries] mirror cleanup failed for ${id}:`, err instanceof Error ? err.message : err);
      }
    }

    return reply.code(200).send({ success: true });
  });

  /**
   * GET /refunds/pending — refunds awaiting the merchant's enclave TOTP.
   *
   * Cosign-authorized refunds are no longer auto-executed by the poller
   * (the enclave requires a live action-bound TOTP — Pillar 8). The poller
   * registers them here; the DeFi Tracker lists them so the merchant can
   * authorize execution with their authenticator code.
   */
  app.get('/refunds/pending', async (_req, reply) => {
    // Session-auth only (global hook) — viewing one's own pending refunds
    // shouldn't require an elevated sensitive session. The actual authorize
    // (POST) is sensitive-auth gated.
    const pending = listPendingRefunds().map((t) => ({
      taskId: t.id,
      refundAmount: t.refundAmount,
      asset: t.asset,
      network: t.network,
      toAddress: t.toAddress,
      reason: t.reason,
      invoiceId: t.invoiceId,
    }));
    return reply.code(200).send({ refunds: pending });
  });

  /**
   * POST /refunds/authorize — merchant authorizes one pending refund with a
   * live enclave TOTP. The TOTP never leaves the merchant's machine + this
   * agent (it is NOT routed through RIFT), preserving the independent factor.
   * Runs the full refund lifecycle (sign in enclave → broadcast → report to
   * RIFT). Body: { taskId, totpCode }.
   */
  app.post('/refunds/authorize', async (req, reply) => {
    // No requireSensitiveAuthGate — a refund is already gated by the RIFT owner
    // cosign (Ed25519, owner 2FA) carried on the task AND the live enclave TOTP
    // verified below. That pair is strictly stronger than a local password, so
    // the sensitive-auth gate is redundant here (same rationale as /cosign-apply).
    const body = req.body as { taskId?: string; totpCode?: string };
    if (!body?.taskId) return reply.code(400).send({ error: 'taskId required' });
    if (!body?.totpCode || !/^\d{6}$/.test(body.totpCode)) {
      return reply.code(400).send({ error: 'A 6-digit authenticator code is required' });
    }

    const task = getPendingRefund(body.taskId);
    if (!task) {
      return reply.code(404).send({ error: 'Refund not found or no longer awaiting authorization' });
    }
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected. Start the agent first.' });
    }
    const client = makeApiClient();
    if (!client) {
      return reply.code(503).send({ error: 'RIFT connection not configured.' });
    }

    try {
      const status = await client.getStatus({ internal: true });
      const log = await executeTask(
        task,
        status,
        client,
        getRpcUrls(),
        enclaveSigner,
        undefined,
        // Record progress to the activity log — the poller does this for tasks it
        // runs, but cosign refunds execute HERE, so without this their progress
        // and final status are never recorded and the UI stays stuck on the last
        // poller-logged "Awaiting cosign approval".
        (l) => addLog(l),
        body.totpCode,
      );
      // Always record the terminal status (success/error) so the activity log —
      // and the DeFi Tracker UI that reads it — reflects the real outcome.
      addLog(log);

      if (log.status === 'success') {
        removePendingRefund(body.taskId);
        return reply.code(200).send({ success: true, message: log.message });
      }
      // Wrong/expired TOTP, enclave error, etc. — keep it pending so the
      // merchant can retry with a fresh code.
      return reply.code(400).send({ error: log.message || 'Refund authorization failed' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(`[refunds] authorize failed for ${body.taskId}: ${msg}`);
      return reply.code(400).send({ error: `Refund failed: ${msg}` });
    }
  });

  /**
   * Set a beneficiary as the default for its rail. Metadata-only —
   * the auto-IBAN plan classifies this as "free": all beneficiaries
   * are already cosign-allowlisted, so changing the default only
   * steers among already-approved destinations. No cosign, no enclave
   * call. The agent just proxies to RIFT, which atomically clears the
   * old default + sets the new one (partial unique index enforces
   * "at most one default per rail" at the DB level too).
   *
   * Bearer auth is the standard agent gate; no sensitive-auth-gate
   * since this can't redirect funds outside the cosign-allowlisted
   * set.
   */
  app.post('/beneficiaries/:id/default', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!id) return reply.code(400).send({ error: 'id required' });
    const client = makeApiClient();
    if (!client) return reply.code(503).send({ error: 'Agent not configured (no RIFT API client)' });
    try {
      const result = await client.setBeneficiaryDefault(id);
      return reply.code(200).send(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(`[beneficiaries] setBeneficiaryDefault failed for ${id}: ${msg}`);
      return reply.code(502).send({ error: `Failed to set default: ${msg}` });
    }
  });

  /**
   * Per-provider bank-transfer toggle. When false (default), the enclave
   * refuses to sign request_fiat_withdraw calls regardless of beneficiary
   * state — operator's "stop the world" switch.
   *
   * Plain checkbox (no cosign / no 2FA — deliberate relaxation,
   * merchant decision 2026-06-12): the toggle only steers funds between
   * "stay at exchange" and "withdraw to an already-cosign-allowlisted
   * BoG IBAN". The allowlist itself keeps full cosign + TOTP + device.
   * The conversion ↔ bank-transfer interlock is enforced in the enclave
   * (flip-time AND withdraw-time).
   */
  app.post('/bank-transfer-toggle', async (req, reply) => {
    const body = req.body as { provider?: string; enabled?: boolean };
    if (!body?.provider || typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'provider (string) and enabled (boolean) required' });
    }
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected. Start the agent first.' });
    }
    try {
      await enclaveSigner.setAutomationToggle('bank_transfer', body.provider, body.enabled);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      // Self-heal: installs that enabled conversion through the OLD cosign
      // flow (before the enclave's conversion map existed) have a sealed
      // map missing the entry — the enclave then refuses bank-transfer
      // enable even though the agent store says conversion is on. Sync
      // the sealed flag from the agent store and retry once.
      if (body.enabled && msg.includes('auto-conversion is off') && isConversionEnabled(body.provider)) {
        try {
          await enclaveSigner.setAutomationToggle('conversion', body.provider, true);
          await enclaveSigner.setAutomationToggle('bank_transfer', body.provider, true);
        } catch (retryErr) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : 'Unknown error';
          return reply.code(400).send({ error: retryMsg });
        }
      } else {
        return reply.code(400).send({ error: msg });
      }
    }
    // Persist sealed state so a restart doesn't roll the toggle back.
    try {
      const snap = await enclaveSigner.getSnapshot();
      setEnclaveSnapshot(snap.data);
    } catch (snapErr) {
      console.warn('[bank-transfer-toggle] Snapshot save failed (non-fatal):', snapErr instanceof Error ? snapErr.message : snapErr);
    }
    // Mirror to RIFT — invoice creation reads Merchant.bankTransferEnabled
    // to decide whether to show the IBAN picker + gross-up fees. Best
    // effort: sealed enclave state is canonical; the mirror is display/
    // pricing only and reconciles on the next successful toggle.
    const client = makeApiClient();
    if (client) {
      try {
        await client.setBankTransferMirror(body.provider, body.enabled);
      } catch (err) {
        console.warn('[bank-transfer-toggle] RIFT mirror failed:', err instanceof Error ? err.message : err);
      }
    }
    return reply.code(200).send({ success: true, enabled: body.enabled });
  });

  // ===== Gas Wallet =====

  app.get('/gas-wallet', async () => {
    // Enclave-only: derive gas wallet addresses via enclave signer
    // (cached — addresses don't change for a given seed).
    if (!enclaveSigner) return { error: 'Enclave not connected. Start the agent first.' };

    try {
        if (!cachedEvmGasAddress) {
          const evmGas = await enclaveSigner.deriveAddress(0, 'ethereum', true);
          cachedEvmGasAddress = evmGas.address;
        }
        if (!cachedTronGasAddress) {
          try {
            const tronGas = await enclaveSigner.deriveAddress(0, 'tron', true);
            cachedTronGasAddress = tronGas.address;
          } catch { /* non-fatal */ }
        }

      const rpcUrls = getRpcUrls();
      return await getGasWalletStatus(cachedEvmGasAddress, rpcUrls, cachedTronGasAddress ?? undefined);
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Failed to get gas status' };
    }
  });

  app.get('/wallet-addresses', async () => {
    if (!enclaveSigner) return { error: 'Enclave not connected. Start the agent first.' };

    try {
        const evmGas = await enclaveSigner.deriveAddress(0, 'ethereum', true);
        const deposits = [];
        for (let i = 0; i < 5; i++) {
          const dep = await enclaveSigner.deriveAddress(i, 'ethereum', false);
          deposits.push({ index: i, address: dep.address });
        }

        let tronGasWallet: string | undefined;
        const tronDeposits: Array<{ index: number; address: string }> = [];
        try {
          const tronGas = await enclaveSigner.deriveAddress(0, 'tron', true);
          tronGasWallet = tronGas.address;
          for (let i = 0; i < 5; i++) {
            const dep = await enclaveSigner.deriveAddress(i, 'tron', false);
            tronDeposits.push({ index: i, address: dep.address });
          }
        } catch { /* non-fatal */ }

        return { gasWallet: evmGas.address, deposits, tronGasWallet, tronDeposits };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to derive addresses from enclave' };
    }
  });

  // ===== Conversion Toggle =====

  app.get('/conversion/:id', async (req) => {
    const { id } = req.params as { id: string };
    return { enabled: isConversionEnabled(id) };
  });

  // Conversion toggle — plain checkbox (no cosign / no 2FA; deliberate
  // relaxation, merchant decision 2026-06-12). Converting at the exchange
  // never redirects funds; turning it off in the enclave also cascades
  // bank-transfer off (interlock).
  app.post('/conversion', async (req, reply) => {
    const { providerId, enabled } = req.body as { providerId: string; enabled: boolean };
    if (!providerId || typeof enabled !== 'boolean') {
      return reply.code(400).send({ error: 'providerId (string) and enabled (boolean) required' });
    }
    if (!enclaveSigner) {
      return reply.code(503).send({ error: 'Enclave not connected. Start the agent first.' });
    }
    try {
      await enclaveSigner.setAutomationToggle('conversion', providerId, enabled);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      return reply.code(400).send({ error: msg });
    }
    // Keep the agent-side store in sync — the poller/executor reads this
    // to decide whether to approveConversion() after forwarding.
    setConversionEnabled(providerId, enabled);
    // Persist sealed state so a restart doesn't roll the toggle back.
    try {
      const snap = await enclaveSigner.getSnapshot();
      setEnclaveSnapshot(snap.data);
    } catch (snapErr) {
      console.warn('[conversion] Snapshot save failed (non-fatal):', snapErr instanceof Error ? snapErr.message : snapErr);
    }
    // Conversion OFF cascades bank-transfer OFF in the enclave — mirror
    // that to RIFT so the invoice form stops offering the IBAN picker.
    if (!enabled) {
      const client = makeApiClient();
      if (client) {
        try {
          await client.setBankTransferMirror(providerId, false);
        } catch (err) {
          console.warn('[conversion] RIFT bank-transfer mirror failed:', err instanceof Error ? err.message : err);
        }
      }
    }
    return reply.code(200).send({ success: true, enabled });
  });

  // ===== Settings =====

  app.get('/auto-lock-minutes', async () => ({ minutes: getAutoLockMinutes() }));

  app.post('/auto-lock-minutes', async (req) => {
    const { minutes } = req.body as { minutes: number };
    setAutoLockMinutes(minutes);
    resetAutoLockTimer();
    return { success: true };
  });

  // ===== Task Lifecycle (Dismiss / Reopen) =====

  app.post('/dismiss-task', async (req, reply) => {
    const { taskId } = req.body as { taskId: string };
    if (!taskId) return { error: 'taskId required' };

    // Derive type from taskId prefix. `recover-` (wrong-network recovery) is a
    // refund-shaped task signed via the enclave refund path, so it gets the same
    // refund dismiss-safety guard (never dismiss an already-signed/broadcast tx).
    const taskType: 'forward' | 'refund' =
      (taskId.startsWith('refund-') || taskId.startsWith('recover-')) ? 'refund' : 'forward';

    // SAFETY: never dismiss a refund whose transaction has already been signed
    // or broadcast. Dismiss reports USER_DISMISSED → the server marks the
    // refund permanently failed with NO on-chain check, and a late /complete
    // is then dropped. If the customer already received funds on-chain, the
    // merchant could re-issue the refund → double-send. signedRawTx/refundTxHash
    // are persisted once the enclave has signed (broadcast happens in the same
    // call), so their presence means a refund tx is in flight or done. A
    // human-timescale dismiss lands well after these are written; the
    // microsecond sign→persist window is additionally backstopped by the
    // enclave's per-refund_id dedup (a re-execution after a crash is rejected
    // as DUPLICATE before a second broadcast).
    //
    // getTaskState reads the sensitive store, which throws when the wallet is
    // locked. A locked wallet implies nothing was signed, so on lock (or any
    // read error) we treat the refund as not-yet-broadcast and allow dismiss
    // rather than returning a 500.
    if (taskType === 'refund') {
      let alreadyBroadcast = false;
      try {
        const st = getTaskState(taskId);
        alreadyBroadcast = !!(st?.signedRawTx || st?.refundTxHash);
      } catch {
        alreadyBroadcast = false; // locked / unreadable → no signed tx exists
      }
      if (alreadyBroadcast) {
        return reply.code(409).send({
          error: 'This refund has already been signed/broadcast and cannot be dismissed. ' +
            'Wait for it to confirm — dismissing it now risks a double refund.',
          code: 'REFUND_ALREADY_BROADCAST',
        });
      }
    }

    // Abort running task + add to memory blocklist
    poller?.cancelTask(taskId);

    // Tell server to mark as FAILED with USER_DISMISSED
    const apiConfig = getApiConfig();
    if (apiConfig.key) {
      const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
      try {
        await apiClient.failTask(taskId, 'Dismissed by user', 'USER_DISMISSED');
      } catch (err) {
        console.warn('[dismiss] Failed to report dismissal to server:', err);
      }
    }

    // Permanent activity log for restart recovery
    addActivityHistory({
      taskId,
      type: taskType,
      status: 'error',
      message: 'Task dismissed',
      timestamp: new Date().toISOString(),
    });

    return { success: true };
  });

  app.post('/reopen-task', async (req) => {
    const { taskId } = req.body as { taskId: string };
    if (!taskId) return { error: 'taskId required' };

    const taskType: 'forward' | 'refund' =
      (taskId.startsWith('refund-') || taskId.startsWith('recover-')) ? 'refund' : 'forward';

    // Remove from memory blocklist
    poller?.undismissTask(taskId);

    // Tell server to reset FAILED state
    const apiConfig = getApiConfig();
    if (apiConfig.key) {
      const apiClient = new RiftApiClient(apiConfig.url, apiConfig.key, INSTANCE_ID);
      try {
        await apiClient.reopenTask(taskId);
      } catch (err) {
        console.warn('[reopen] Failed to reopen task on server:', err);
      }
    }

    // Activity log
    addActivityHistory({
      taskId,
      type: taskType,
      status: 'waiting',
      message: 'Task resumed',
      timestamp: new Date().toISOString(),
    });

    return { success: true };
  });

  // ===== Activity History =====

  app.get('/activity-history', async () => {
    return { history: getActivityHistory() };
  });

  // No DELETE for /activity-history — task history is permanent

  // ===== Transfer Ledger =====

  app.get('/transfer-ledger', async () => {
    return { ledger: getTransferLedger() };
  });

  // ===== Reset Wallet — cosign-only, no password fallback =====
  // Full reset goes through: cosignGate → RIFT approval → cosign-apply → server reset → enclave clear → local wipe.
  // A root attacker cannot bypass this because the enclave requires a valid RIFT signature.

  app.post('/reset-wallet', async (req: FastifyRequest, reply: FastifyReply) => {
    const gate = requireSensitiveAuthGate(req);
    if (gate) return reply.code(403).send(gate);
    await cosignGate(reply, 'reset_wallet', {});
  });

  // ===== Update =====

  // Read current version from package.json (resolved at startup)
  // Read current version — try multiple paths to cover:
  // - Bundled: agent.js at ~/enclave-wallet/ → package.json same dir
  // - Dev tsx: src/api/server.ts → ../../package.json (agent/package.json)
  let currentAgentVersion: string | null = null;
  const versionPaths = [
    join(process.cwd(), 'package.json'),           // bundled: cwd is ~/enclave-wallet/
    join(__dirname, 'package.json'),                // bundled: __dirname is ~/enclave-wallet/
    join(dirname(__dirname), 'package.json'),       // dev: src/api/ → src/
    join(dirname(dirname(__dirname)), 'package.json'), // dev: src/api/ → agent/
  ];
  for (const pkgPath of versionPaths) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      if (pkg.version) {
        currentAgentVersion = pkg.version;
        break;
      }
    } catch {
      // try next path
    }
  }

  // Semver comparison: returns true if b is newer than a (e.g. "2.0.8" < "2.0.10")
  function isNewerVersion(current: string, latest: string): boolean {
    const a = current.split('.').map(Number);
    const b = latest.split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (bv > av) return true;
      if (bv < av) return false;
    }
    return false; // equal
  }

  // Cache latest version check (5 min) to prevent spamming RIFT server
  let cachedLatestVersion: string | null = null;
  let latestVersionCachedAt = 0;
  const LATEST_VERSION_CACHE_MS = 5 * 60 * 1000;

  app.get('/update-status', async (req: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    const force = (req.query as { force?: string }).force !== undefined;

    if (!force && now - latestVersionCachedAt < LATEST_VERSION_CACHE_MS && cachedLatestVersion !== null) {
      return reply.send({
        currentVersion: currentAgentVersion,
        latestVersion: cachedLatestVersion,
        updateAvailable: currentAgentVersion !== null && isNewerVersion(currentAgentVersion, cachedLatestVersion),
      });
    }

    const apiConfig = getApiConfig();
    let latestVersion: string | null = cachedLatestVersion;

    if (apiConfig.url && apiConfig.key) {
      try {
        const res = await fetch(`${apiConfig.url}/api/agent/status`, {
          headers: {
            'Authorization': `Bearer ${apiConfig.key}`,
            'x-agent-instance-id': INSTANCE_ID,
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const data = await res.json() as { latestAgentVersion?: string };
          latestVersion = data.latestAgentVersion ?? null;
          if (latestVersion) {
            cachedLatestVersion = latestVersion;
            latestVersionCachedAt = now;
          }
        }
      } catch {
        // RIFT server unreachable — use cached or null
      }
    }

    return reply.send({
      currentVersion: currentAgentVersion,
      latestVersion,
      updateAvailable: latestVersion !== null && currentAgentVersion !== null && isNewerVersion(currentAgentVersion, latestVersion),
    });
  });

  // ── Update with job-scoped MFA ──
  // Each update gets a unique job ID. Signal files include the ID to prevent cross-wiring.
  let activeUpdateJobId: string | null = null;
  let updateJobError: string | null = null;
  let updateJobRunning = false;
  let mfaCodeSubmittedAt: number | null = null; // timestamp of last MFA code submission

  app.post('/update', async (req: FastifyRequest, reply: FastifyReply) => {
    // No sensitive-auth gate (2026-06-12 relaxation): the updater can only
    // fast-forward to the latest official CI-built release, and a PCR0
    // change still requires the AWS KMS MFA. Worst case without the gate
    // is a nuisance restart, not code injection.

    if (activeUpdateJobId && updateJobRunning) {
      return reply.code(409).send({ error: 'Update already in progress', jobId: activeUpdateJobId });
    }

    const apiConfig = getApiConfig();
    if (!apiConfig.url || !apiConfig.key) {
      return reply.code(400).send({ error: 'API not configured' });
    }

    // Generate unique job ID for this update
    const jobId = crypto.randomBytes(8).toString('hex');
    activeUpdateJobId = jobId;
    updateJobError = null;
    updateJobRunning = true;
    mfaSubmitCount = 0; // Reset MFA attempt counter for new job
    mfaCodeSubmittedAt = null;

    // Write API key to temp file (not env var — prevents leaking via ps)
    const { writeFileSync: writeTmp, unlinkSync: unlinkTmp, openSync, closeSync, readSync } = await import('fs');
    const tmpKeyFile = `/tmp/.rift-update-key-${jobId}`;
    writeTmp(tmpKeyFile, apiConfig.key, { mode: 0o600 });

    // Log file captures install.sh output for error reporting
    const logFile = `/tmp/.rift-update-log-${jobId}`;

    const envVars: Record<string, string> = {
      ...process.env as Record<string, string>,
      RIFT_URL: apiConfig.url,
      KEY_FILE: tmpKeyFile,
      RIFT_UPDATE_JOB_ID: jobId,
    };

    // Spawn the update in a new session (setsid) so it survives systemd cgroup cleanup
    // Capture stdout+stderr to log file for error reporting
    const updateScript = `KEY=$(cat "$KEY_FILE") && rm -f "$KEY_FILE" && curl -fsSL "$RIFT_URL/api/agent/install-script" | bash -s -- "$KEY" && sudo systemctl restart enclave-wallet`;
    const logFd = openSync(logFile, 'w', 0o600);
    const child = spawn('setsid', ['bash', '-c', updateScript], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: envVars,
    });
    child.unref();
    closeSync(logFd);

    // Track exit code — clear job on completion, capture errors
    child.on('exit', (code) => {
      updateJobRunning = false;
      if (code !== 0 && code !== null) {
        // Read last 500 bytes of log for error message
        try {
          const fd = openSync(logFile, 'r');
          const buf = Buffer.alloc(500);
          const stat = statSync(logFile);
          const offset = Math.max(0, stat.size - 500);
          readSync(fd, buf, 0, 500, offset);
          closeSync(fd);
          updateJobError = `Install failed (exit ${code}): ${buf.toString('utf-8').trim().split('\n').pop()}`;
        } catch {
          updateJobError = `Install failed with exit code ${code}`;
        }
      }
      // Cleanup log file after 30 min (longer retention for debugging)
      setTimeout(() => { try { unlinkTmp(logFile); } catch {} }, 30 * 60_000);
      // Clear active job after 1 min (allow error to be read)
      setTimeout(() => { if (activeUpdateJobId === jobId) { activeUpdateJobId = null; updateJobError = null; } }, 60_000);
    });

    // Cleanup temp file if script hasn't read it within 30s (safety net)
    setTimeout(() => { try { unlinkTmp(tmpKeyFile); } catch {} }, 30_000);

    // Safety: clear stuck job after 15 min
    setTimeout(() => { if (activeUpdateJobId === jobId) { activeUpdateJobId = null; updateJobRunning = false; updateJobError = null; } }, 15 * 60_000);

    return reply.send({ success: true, jobId });
  });

  // Deferred MFA endpoints — scoped to active update job ID.
  // install.sh writes /tmp/.rift-mfa-needed-{jobId}, waits for /tmp/.rift-mfa-code-{jobId}.

  app.get('/update-mfa-status', async (_req: FastifyRequest, reply: FastifyReply) => {
    // Auth: Bearer token required (global onRequest hook). Not in PUBLIC_PATHS.
    if (!activeUpdateJobId) {
      return reply.send({ mfaNeeded: false, jobId: null, error: null, running: false });
    }

    try {
      const { existsSync, readFileSync } = await import('fs');
      const signalFile = `/tmp/.rift-mfa-needed-${activeUpdateJobId}`;
      const needed = existsSync(signalFile);
      const pcr0 = needed ? readFileSync(signalFile, 'utf-8').trim() : null;
      // mfaVerifying: code was submitted recently, signal file consumed, but no result yet
      // This prevents the UI from showing "MFA accepted" during the STS verification window
      const mfaVerifying = !needed && !updateJobError && updateJobRunning
        && mfaCodeSubmittedAt !== null && (Date.now() - mfaCodeSubmittedAt) < 30_000;
      // Clear submitted timestamp when signal file reappears (retry) or job ends
      if (needed || !updateJobRunning || updateJobError) {
        mfaCodeSubmittedAt = null;
      }
      return reply.send({ mfaNeeded: needed, mfaVerifying, pcr0, jobId: activeUpdateJobId, error: updateJobError, running: updateJobRunning });
    } catch {
      return reply.send({ mfaNeeded: false, mfaVerifying: false, jobId: activeUpdateJobId, error: updateJobError, running: updateJobRunning });
    }
  });

  // Rate limit: max 3 MFA submissions per update job (matches install.sh's 3 attempts)
  let mfaSubmitCount = 0;

  app.post('/update-mfa-code', async (req: FastifyRequest, reply: FastifyReply) => {
    // No sensitive-auth gate — this endpoint relays the AWS MFA code,
    // which IS the second factor; gating it behind another 2FA was pure
    // friction. Rate-limited to 3 attempts per job below.

    const { mfaCode, jobId } = (req.body as { mfaCode?: string; jobId?: string }) || {};
    if (!mfaCode || mfaCode.length < 6) {
      return reply.code(400).send({ error: 'MFA code must be at least 6 digits' });
    }
    if (!jobId || jobId !== activeUpdateJobId) {
      mfaSubmitCount = 0; // Reset for new job
      return reply.code(409).send({ error: 'No matching update job in progress' });
    }
    if (mfaSubmitCount >= 3) {
      return reply.code(429).send({ error: 'Maximum MFA attempts reached. Wait for the update to finish or retry later.' });
    }
    mfaSubmitCount++;

    try {
      const { existsSync, writeFileSync: writeTmp } = await import('fs');
      const signalFile = `/tmp/.rift-mfa-needed-${jobId}`;
      if (!existsSync(signalFile)) {
        return reply.code(409).send({ error: 'No update waiting for MFA' });
      }
      writeTmp(`/tmp/.rift-mfa-code-${jobId}`, mfaCode, { mode: 0o600 });
      mfaCodeSubmittedAt = Date.now();
      return reply.send({ success: true });
    } catch {
      return reply.code(500).send({ error: 'Failed to relay MFA code' });
    }
  });

  // ===== Pillar 8: Auto-connect to enclave on startup =====
  // Runs in background — server starts immediately for /health + /setup-seed.
  // Enclave may not be ready yet (Nitro still booting). Retries until connected.
  // The outer `if (isEnclaveMode())` gate is gone with the Pillar 4 wipe; the
  // module-level startup guard already ensured we're in enclave mode.
  {
    const autoConnect = async () => { try {
        if (!process.env.RIFT_ENCLAVE_PCR0) {
          console.warn('[auto-connect] RIFT_ENCLAVE_PCR0 not set — skipping auto-connect');
          return;
        }
        const expectedPcrs = {
          pcr0: process.env.RIFT_ENCLAVE_PCR0!,
          pcr1: process.env.RIFT_ENCLAVE_PCR1 || undefined,
          pcr2: process.env.RIFT_ENCLAVE_PCR2 || undefined,
        };

        const signer = new EnclaveSigner({
          kmsRelayHandler: createKmsRelayHandler(),
          expectedPcrs,
        });
        await signer.connect();
        console.log('[auto-connect] Connected to enclave');

        const { sessionPubkey, verified } = await signer.getAttestation();
        // Always `verified` in production post-wipe; stale branch kept for log parity.
        console.log(`[auto-connect] Attestation ${verified ? 'verified' : 'unverified'}`);

        // Wire reconnect callbacks
        signer.onPaused = () => {
          console.warn('[auto-connect] Connection paused — entering INERT');
          poller?.stop(); poller = null;
          agentState = 'INERT';
        };
        signer.onReconnected = () => {
          console.log('[auto-connect] Reconnected — INERT');
          try {
            const snap = getEnclaveSnapshot();
            if (snap) signer.restoreSnapshot(snap).catch(() => {});
          } catch {}
          agentState = 'INERT';
        };
        signer.onConnectionLost = () => {
          console.error('[auto-connect] Connection lost permanently');
          poller?.stop(); poller = null;
          enclaveSigner = null;
          agentState = 'SETUP';
        };
        signer.startKeepalive();
        enclaveSigner = signer;

        // Auto-restore enclave state after restart (Nitro enclaves lose all state on stop)
        try {
          let status = await signer.getStatus();

          // If enclave is fresh but we have a KMS blob, import the seed
          if (!status.initialized && getKmsSeedBlob()) {
            console.log('[auto-connect] Fresh enclave, KMS blob exists — importing seed...');
            try {
              const blob = getKmsSeedBlob()!;
              await signer.importSeed(blob);
              console.log('[auto-connect] Seed imported via KMS relay');
            } catch (importErr) {
              if (importErr instanceof Error && importErr.message.includes('already imported')) {
                console.log('[auto-connect] Seed already in enclave');
              } else {
                console.warn('[auto-connect] Seed import failed:', importErr instanceof Error ? importErr.message : importErr);
              }
            }
          }

          // Restore snapshot (devices, TOTP, cosign, email config, allowlist)
          if (!status.provisioned) {
            try {
              const snap = getEnclaveSnapshot();
              if (snap) {
                const restored = await signer.restoreSnapshot(snap);
                console.log(`[auto-connect] Snapshot restored (v${restored.version})`);
                status = await signer.getStatus(); // Refresh after restore
              }
            } catch (snapErr) {
              console.warn('[auto-connect] Snapshot restore failed:', snapErr instanceof Error ? snapErr.message : snapErr);
            }
          }

          // Mirror trusted devices to RIFT (monitoring dashboard)
          if (status.initialized && status.provisioned) {
            try {
              const devices = await signer.listTrustedDevices();
              const apiCfg = getApiConfig();
              if (apiCfg.key && apiCfg.url && devices.length > 0) {
                for (const d of devices) {
                  await fetch(`${apiCfg.url}/api/agent/trusted-devices`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiCfg.key}` },
                    body: JSON.stringify({ action: 'add', pubkey: d.pubkey, label: d.label, ip: d.ip }),
                    signal: AbortSignal.timeout(10_000),
                  }).catch(() => {});
                }
                console.log(`[auto-connect] Mirrored ${devices.length} trusted device(s) to RIFT`);
              }
            } catch { /* non-fatal — monitoring only */ }
          }

          // Determine state
          if (status.initialized && status.totpConfigured && status.provisioned) {
            agentState = 'INERT';
            console.log('[auto-connect] Fully restored — INERT (waiting for /activate)');
          } else if (status.initialized) {
            console.log('[auto-connect] Partially provisioned — SETUP (needs /start)');
          } else {
            console.log('[auto-connect] No seed — SETUP');
          }
        } catch {}
      } catch (err) {
        console.warn('[auto-connect] Failed to connect, retrying in 5s:', err instanceof Error ? err.message : err);
        await new Promise(r => setTimeout(r, 5000));
        autoConnect(); // Retry (background, non-blocking)
      }
    };
    autoConnect();
  }

  // ===== Cosign pubkey rotation (emergency) =====
  //
  // Used when RIFT cosign was invalidated (e.g. RIFT password reset wiped the
  // privkey) and a new keypair was generated on RIFT. The enclave still has
  // the OLD pubkey pinned. Normal `set_rift_pubkey` cannot rotate it (would
  // require OLD signature). This flow uses 4 factors verified by the enclave:
  //   - trusted device v2 sig, enclave TOTP, email OTP (bound to new_pubkey),
  //     RIFT-signed intent (signed by NEW privkey, proves RIFT consents).
  // See enclave/src/main.rs handle_rotate_rift_pubkey for the full rationale.

  // In-memory pending rotation — bound to a single in-progress request.
  // Cleared on success, failure, or timeout (10 min).
  interface PendingCosignRotation {
    requestId: string;
    newPubkey: string;           // lowercased hex
    devicePubkey: string;
    expiresAt: number;           // unix seconds
  }
  let pendingCosignRotation: PendingCosignRotation | null = null;

  // Step 1: start a rotation — generates email OTP bound to new_pubkey + device + request_id.
  // Requires a trusted device signature up-front (matches request-totp-reprovision).
  app.post('/request-cosign-rotation', async (req, reply) => {
    if (!enclaveSigner) return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });
    const { devicePubkey: rpDevicePubkey, deviceNonce, deviceExpiresAt: rpDeviceExpiresAt, deviceSignature } = req.body as {
      devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
    };
    if (!rpDevicePubkey || !deviceNonce || !rpDeviceExpiresAt || !deviceSignature) {
      return reply.code(400).send({ error: 'Trusted device required', code: 'DEVICE_NOT_TRUSTED' });
    }

    // Verify trusted device BEFORE any side-effects
    try {
      const dr = await enclaveSigner.checkTrustedDevice(rpDevicePubkey, deviceNonce, rpDeviceExpiresAt, deviceSignature);
      if (!dr.trusted) return reply.code(403).send({ error: 'Device not recognized', code: 'DEVICE_NOT_TRUSTED' });
    } catch {
      return reply.code(403).send({ error: 'Device verification failed', code: 'DEVICE_NOT_TRUSTED' });
    }
    if (!consumeNonce(deviceNonce, rpDevicePubkey, 'cosign_rotation_request')) {
      return reply.code(400).send({ error: 'Invalid or expired device challenge' });
    }

    // Fetch current cosign pubkey from RIFT
    const apiCfg = getApiConfig();
    if (!apiCfg.key || !apiCfg.url) return reply.code(503).send({ error: 'RIFT API not configured' });
    const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);
    let newPubkey: string;
    try {
      const cosignCfg = await apiClient.getCosignConfig();
      if (!cosignCfg.enabled || !cosignCfg.publicKey) {
        return reply.code(400).send({ error: 'Co-signer is not enabled on your RIFT account. Enable it on the RIFT dashboard first.' });
      }
      newPubkey = cosignCfg.publicKey.toLowerCase();
    } catch (err) {
      return reply.code(502).send({ error: `Failed to fetch cosign config: ${err instanceof Error ? err.message : String(err)}` });
    }

    // Generate request_id and ask enclave to produce email OTP bound to (device + request_id + new_pubkey).
    const requestId = crypto.randomUUID();
    const newPubkeyHash = crypto.createHash('sha256').update(newPubkey).digest('hex');

    let otpResult: { otp: string; merchantEmail: string };
    try {
      otpResult = await enclaveSigner.generateEmailOtp('cosign_rotation', rpDevicePubkey, requestId, newPubkeyHash);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('RATE_LIMITED')) return reply.code(429).send({ error: 'Too many attempts. Try again later.' });
      return reply.code(500).send({ error: `Failed to generate verification code: ${msg}` });
    }

    // Send email via merchant's Resend config (same pipeline as totp-reprovision).
    const sendConfig = await getEmailSendingConfig();
    if (!sendConfig) {
      return reply.code(500).send({ error: 'Email not configured. Set up notifications first.' });
    }
    try {
      const { Resend } = await import('resend');
      const resend = new Resend(sendConfig.resendApiKey);
      await resend.emails.send({
        from: sendConfig.fromAddress,
        to: sendConfig.merchantEmail,
        subject: 'DeFi Tracker Co-signer Re-pair — verification code',
        html: `<p>Your RIFT co-signer keypair was regenerated. To re-pair your DeFi Tracker with the new key, confirm with:</p>
          <p><strong>Your verification code:</strong> <code style="font-size:24px;letter-spacing:4px">${otpResult.otp}</code></p>
          <p>This code expires in 5 minutes. You will also be asked for your RIFT password + 2FA code inside the wallet.</p>
          <p>If you didn't request this, ignore this email.</p>`,
      });
    } catch (emailErr) {
      console.error('[cosign-rotation] Failed to send email:', emailErr instanceof Error ? emailErr.message : emailErr);
      return reply.code(500).send({ error: 'Failed to send verification email. Check notification settings.' });
    }

    const expiresAt = Math.floor(Date.now() / 1000) + 600; // 10 min
    pendingCosignRotation = { requestId, newPubkey, devicePubkey: rpDevicePubkey, expiresAt };

    return {
      success: true,
      requestId,
      newPubkey,
      expiresAt: expiresAt * 1000, // ms for client
      message: 'If this email matches your account, a verification code has been sent.',
    };
  });

  // Step 2: complete the rotation — all factors submitted.
  app.post('/rotate-cosign', async (req, reply) => {
    if (!enclaveSigner) return reply.code(503).send({ error: 'Enclave not connected', code: 'ENCLAVE_REQUIRED' });

    const {
      requestId, emailOtp, riftPassword, riftTotpCode, enclaveTotpCode,
      devicePubkey: rpDevicePubkey, deviceNonce, deviceExpiresAt: rpDeviceExpiresAt, deviceSignature,
    } = req.body as {
      requestId?: string; emailOtp?: string; riftPassword?: string; riftTotpCode?: string; enclaveTotpCode?: string;
      devicePubkey?: string; deviceNonce?: string; deviceExpiresAt?: number; deviceSignature?: string;
    };

    if (!requestId || !emailOtp || !enclaveTotpCode || !rpDevicePubkey || !deviceNonce || !rpDeviceExpiresAt || !deviceSignature) {
      return reply.code(400).send({ error: 'Missing required fields' });
    }
    if (!riftPassword || !riftTotpCode) {
      return reply.code(400).send({ error: 'RIFT password and RIFT 2FA code required' });
    }
    if (!pendingCosignRotation || pendingCosignRotation.requestId !== requestId) {
      return reply.code(400).send({ error: 'No pending rotation matches this request. Restart the flow.' });
    }
    if (Date.now() / 1000 > pendingCosignRotation.expiresAt) {
      pendingCosignRotation = null;
      return reply.code(400).send({ error: 'Rotation request expired. Restart the flow.' });
    }
    if (pendingCosignRotation.devicePubkey !== rpDevicePubkey) {
      return reply.code(400).send({ error: 'Device mismatch with pending request' });
    }

    // Consume the device challenge nonce so it can't be reused. Matches the
    // pattern of every other device-gated route (e.g. /reset-password,
    // /reprovision-totp). Defense-in-depth on top of the v2 action-bound
    // signature + request_id single-use.
    if (!consumeNonce(deviceNonce, rpDevicePubkey, 'cosign_rotation')) {
      return reply.code(400).send({ error: 'Invalid or expired device challenge' });
    }

    const newPubkey = pendingCosignRotation.newPubkey;

    // Ask RIFT to sign the rotation intent with the NEW privkey (requires password + TOTP).
    const apiCfg = getApiConfig();
    if (!apiCfg.key || !apiCfg.url) return reply.code(503).send({ error: 'RIFT API not configured' });
    const apiClient = new RiftApiClient(apiCfg.url, apiCfg.key, INSTANCE_ID);

    let signature: string;
    try {
      const intent = await apiClient.requestCosignRotationIntent({
        newPubkey, requestId, password: riftPassword, totpCode: riftTotpCode,
      });
      signature = intent.signature;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[cosign-rotation] Intent signing failed:', msg);
      if (msg.includes('Invalid password') || msg.includes('Invalid verification code')) {
        return reply.code(400).send({ error: 'RIFT password or 2FA code is incorrect.' });
      }
      return reply.code(400).send({ error: `RIFT rejected the rotation intent: ${msg}` });
    }

    // Hand off to the enclave — it verifies all 4 factors and rotates atomically.
    try {
      await enclaveSigner.rotateRiftPubkey({
        newPubkey,
        newPubkeySignature: signature,
        totpCode: enclaveTotpCode,
        emailOtp,
        requestId,
        expiresAt: pendingCosignRotation.expiresAt,
        devicePubkey: rpDevicePubkey,
        deviceNonce,
        deviceExpiresAt: rpDeviceExpiresAt,
        deviceSignature,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[cosign-rotation] Enclave rejected:', msg);
      return reply.code(400).send({ error: `Enclave rejected rotation: ${msg}` });
    }

    // Persist the updated enclave state so the new pubkey survives restarts.
    try {
      const snap = await enclaveSigner.getSnapshot();
      setEnclaveSnapshot(snap.data);
    } catch (snapErr) {
      console.error('[cosign-rotation] CRITICAL: snapshot save failed after rotation:', snapErr);
      // Don't fail the request — the rotation succeeded; next snapshot save will capture it.
    }

    pendingCosignRotation = null;
    console.log('[cosign-rotation] Rotated enclave cosign pubkey to', newPubkey.slice(0, 16));
    return { success: true, newPubkey };
  });

  // ===== Listen =====

  if (opts.socketPath) {
    await app.listen({ path: opts.socketPath });
  } else {
    await app.listen({ port: opts.port || 9100, host: '127.0.0.1' });
  }

  return app;
}
