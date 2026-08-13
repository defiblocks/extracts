/**
 * Cloudflare for SaaS Custom Hostnames API client.
 *
 * Replaces Railway custom-domain provisioning. Each merchant's domain becomes
 * a CF Custom Hostname under the rift.ge zone. CF auto-issues SSL via SSL.com /
 * Let's Encrypt / Google Trust Services and proxies traffic through the
 * Fly.io Caddy relay (`relay-fly.rift.ge`) before it reaches Railway.
 *
 * Required env vars (operations are no-ops if missing):
 *   CF_CUSTOM_HOSTNAMES_TOKEN  — token with Zone:SSL+Certificates:Edit on rift.ge zone
 *   CLOUDFLARE_ZONE_ID         — rift.ge zone ID
 *   CF_SAAS_CNAME_TARGET       — what merchants are instructed to CNAME to (default: customers.rift.ge)
 *
 * Per-hostname routing config:
 *   custom_origin_server = relay-fly.rift.ge
 *   custom_origin_sni    = relay-fly.rift.ge
 *   ssl.method           = "http"  — CF serves the validation file via the proxied path
 *   ssl.type             = "dv"
 */

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

const FLY_RELAY_HOSTNAME = 'relay-fly.rift.ge';

const REQUEST_TIMEOUT_MS = 15_000;

let notConfiguredLogged = false;

function getConfig() {
  return {
    token: process.env.CF_CUSTOM_HOSTNAMES_TOKEN,
    zoneId: process.env.CLOUDFLARE_ZONE_ID,
    cnameTarget: process.env.CF_SAAS_CNAME_TARGET || 'customers.rift.ge',
  };
}

export function isCloudflareSaaSConfigured(): boolean {
  const cfg = getConfig();
  return !!(cfg.token && cfg.zoneId);
}

export class DuplicateHostnameError extends Error {
  constructor(hostname: string) {
    super(`Custom hostname already registered: ${hostname}`);
    this.name = 'DuplicateHostnameError';
  }
}

export class HostnameClaimedError extends Error {
  constructor(hostname: string) {
    super(`Custom hostname is registered to a different Cloudflare account: ${hostname}`);
    this.name = 'HostnameClaimedError';
  }
}

interface CfApiResponse<T> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
}

interface CustomHostnameApiShape {
  id: string;
  hostname: string;
  status: string;
  custom_origin_server?: string;
  custom_origin_sni?: string;
  ownership_verification?: {
    type: string;
    name: string;
    value: string;
  };
  verification_errors?: string[];
  ssl?: {
    status: string;
    method?: string;
    type?: string;
    validation_errors?: Array<{ message: string }>;
    validation_records?: Array<{
      txt_name?: string;
      txt_value?: string;
      http_url?: string;
      http_body?: string;
      status?: string;
    }>;
  };
}

export interface CustomHostnameDnsRecord {
  /** "CNAME" or "TXT" */
  type: string;
  /** Full hostname or partial subdomain — caller decides format for merchant UI */
  name: string;
  /** Target value (CNAME target, TXT content) */
  value: string;
  /** "routing" (CNAME → us) or "ownership" (TXT proves merchant controls the domain) */
  purpose: 'routing' | 'ownership';
}

export interface CustomHostnameResult {
  id: string;
  hostname: string;
  status: string;
  sslStatus: string | null;
  validationErrors: Array<{ message: string }> | null;
  dnsRecords: CustomHostnameDnsRecord[];
  cnameTarget: string;
}

async function cfFetch<T>(
  path: string,
  init: { method: string; body?: object } = { method: 'GET' }
): Promise<CfApiResponse<T>> {
  const cfg = getConfig();
  const url = `${CF_API_BASE}${path}`;
  const res = await fetch(url, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  // Parse JSON regardless of status — CF returns structured errors on non-2xx.
  // Read the body as text first so we can include it in error messages when
  // CF returns HTML (gateway errors etc.) instead of structured JSON.
  const bodyText = await res.text();
  let json: CfApiResponse<T> | null = null;
  try {
    json = JSON.parse(bodyText) as CfApiResponse<T>;
  } catch {
    // Truncate to keep log lines manageable; full body is rarely useful.
    const excerpt = bodyText.slice(0, 500);
    throw new Error(`Cloudflare API non-JSON response (HTTP ${res.status}): ${excerpt}`);
  }

  if (!json.success) {
    // Throw with the first CF error code/message — caller decides handling.
    const code = json.errors?.[0]?.code ?? 0;
    const message = json.errors?.[0]?.message ?? `HTTP ${res.status}`;
    const err: Error & { cfCode?: number; cfStatus?: number } = new Error(
      `Cloudflare API error (${code}): ${message}`
    );
    err.cfCode = code;
    err.cfStatus = res.status;
    throw err;
  }

  return json;
}

function mapApiToResult(cnameTarget: string, h: CustomHostnameApiShape): CustomHostnameResult {
  const dnsRecords: CustomHostnameDnsRecord[] = [
    {
      type: 'CNAME',
      name: h.hostname,
      value: cnameTarget,
      purpose: 'routing',
    },
  ];
  if (h.ownership_verification?.name && h.ownership_verification?.value) {
    dnsRecords.push({
      type: h.ownership_verification.type?.toUpperCase() || 'TXT',
      name: h.ownership_verification.name,
      value: h.ownership_verification.value,
      purpose: 'ownership',
    });
  }

  // CF surfaces two distinct error channels:
  //   - top-level `verification_errors`: hostname ownership / DNS routing issues
  //   - `ssl.validation_errors`: SSL cert validation issues (CAA, etc.)
  // Merge both into one merchant-facing list so the UI shows everything.
  const errors: Array<{ message: string }> = [];
  if (h.verification_errors?.length) {
    for (const msg of h.verification_errors) {
      if (msg) errors.push({ message: msg });
    }
  }
  if (h.ssl?.validation_errors?.length) {
    for (const e of h.ssl.validation_errors) {
      if (e?.message) errors.push({ message: e.message });
    }
  }

  return {
    id: h.id,
    hostname: h.hostname,
    status: h.status,
    sslStatus: h.ssl?.status ?? null,
    validationErrors: errors.length > 0 ? errors : null,
    dnsRecords,
    cnameTarget,
  };
}

/**
 * Create a Custom Hostname for a merchant domain.
 * Always does a delayed GET after POST because CF docs note the POST response
 * may not include validation_records / ownership_verification yet.
 *
 * Throws:
 *   - DuplicateHostnameError when CF returns 409 / code 1406 (already exists on this zone)
 *   - HostnameClaimedError when CF returns code 1414 (registered on a different account)
 *   - generic Error otherwise
 */
export async function createCustomHostname(
  hostname: string,
  merchantId: string
): Promise<CustomHostnameResult | null> {
  if (!isCloudflareSaaSConfigured()) {
    if (!notConfiguredLogged) {
      console.log('[CF SaaS] Not configured — custom hostname operations will be skipped');
      notConfiguredLogged = true;
    }
    return null;
  }

  const cfg = getConfig();

  // Free-tier API gates we hit empirically (Apr 28, 2026):
  //   - `custom_metadata` → code 1413 ("No custom metadata access...")
  //   - `custom_origin_sni` → code 1456 ("Access to setting a custom origin
  //     SNI has not been granted...")
  // Both are Enterprise-only via the API. Working around:
  //   - custom_metadata: not sent. We store the merchantId↔hostnameId link
  //     in our DB, which is enough.
  //   - custom_origin_sni: not sent. CF defaults the SNI to the
  //     `custom_origin_server` hostname when SNI isn't explicitly set,
  //     which is `relay-fly.rift.ge` — exactly what Fly's TLS cert covers,
  //     so the relay still receives a valid TLS handshake.
  let createResult: CustomHostnameApiShape;
  try {
    const created = await cfFetch<CustomHostnameApiShape>(
      `/zones/${cfg.zoneId}/custom_hostnames`,
      {
        method: 'POST',
        body: {
          hostname,
          custom_origin_server: FLY_RELAY_HOSTNAME,
          ssl: {
            method: 'http',
            type: 'dv',
          },
        },
      }
    );
    createResult = created.result;
  } catch (err) {
    const e = err as Error & { cfCode?: number; cfStatus?: number };
    // CF returns various codes for duplicate hostnames. Match conservatively:
    //   - 1414 + "different zone/account" → cross-account claim (HostnameClaimed)
    //   - status 409 OR message says "already exists/registered/in use" → duplicate on this zone
    // Generic Errors (including code 1413 for Enterprise-only features etc.)
    // bubble up unmapped so we don't lie to the merchant.
    const claimedByOtherAccount = e.cfCode === 1414 || /different\s+(account|zone)/i.test(e.message);
    const duplicateOnThisZone =
      e.cfStatus === 409 ||
      (/already\s+(?:exists|registered|in use)/i.test(e.message) && !claimedByOtherAccount);
    if (claimedByOtherAccount) throw new HostnameClaimedError(hostname);
    if (duplicateOnThisZone) throw new DuplicateHostnameError(hostname);
    console.error('[CF SaaS] createCustomHostname failed for', hostname, e.message);
    throw err;
  }
  // merchantId is intentionally accepted but not sent to CF — kept in the
  // function signature for log/trace symmetry (we store the link in our DB).
  void merchantId;

  // Mandatory delayed GET — CF docs explicitly note the POST response may not
  // include validation_records / ownership_verification yet. Brief wait + GET.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const fresh = await getCustomHostname(createResult.id);
  if (fresh) {
    console.log('[CF SaaS] Created custom hostname:', hostname, 'id:', createResult.id);
    return fresh;
  }

  // Fallback to whatever the POST returned if the GET was unavailable.
  console.warn('[CF SaaS] Delayed GET failed; returning POST shape for', hostname);
  return mapApiToResult(cfg.cnameTarget, createResult);
}

/**
 * Get current Custom Hostname state — used for status polling and lazy-loading
 * validation records the POST response may have omitted.
 */
export async function getCustomHostname(id: string): Promise<CustomHostnameResult | null> {
  if (!isCloudflareSaaSConfigured()) return null;
  const cfg = getConfig();

  try {
    const got = await cfFetch<CustomHostnameApiShape>(
      `/zones/${cfg.zoneId}/custom_hostnames/${id}`
    );
    return mapApiToResult(cfg.cnameTarget, got.result);
  } catch (err) {
    const e = err as Error & { cfStatus?: number };
    if (e.cfStatus === 404) {
      // Hostname was deleted out from under us.
      return null;
    }
    throw err;
  }
}

/**
 * Delete a Custom Hostname. 404 is treated as success (idempotent).
 */
export async function deleteCustomHostname(id: string): Promise<boolean> {
  if (!isCloudflareSaaSConfigured()) {
    if (!notConfiguredLogged) {
      console.log('[CF SaaS] Not configured — custom hostname operations will be skipped');
      notConfiguredLogged = true;
    }
    return false;
  }
  const cfg = getConfig();

  try {
    await cfFetch<{ id: string }>(
      `/zones/${cfg.zoneId}/custom_hostnames/${id}`,
      { method: 'DELETE' }
    );
    console.log('[CF SaaS] Deleted custom hostname id:', id);
    return true;
  } catch (err) {
    const e = err as Error & { cfStatus?: number };
    if (e.cfStatus === 404) {
      // Already gone — idempotent.
      console.log('[CF SaaS] deleteCustomHostname idempotent (404) id:', id);
      return true;
    }
    console.error('[CF SaaS] deleteCustomHostname failed id:', id, e.message);
    return false;
  }
}
