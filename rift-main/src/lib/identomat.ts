import crypto from 'node:crypto';
import Redis from 'ioredis';

/**
 * Identomat verification provider client — HMAC-signed REST calls to the
 * widget.identomat.com/external-api endpoints documented at
 *   https://coda.io/@identomat/documentation/hmac-authorization-127
 *   https://coda.io/@identomat/documentation/developer-guide-123
 *
 * Auth model:
 *   - `companyKey` identifies our account (sent inside the request body)
 *   - `secretKey` is used to compute HMAC-SHA256(body) → base64 → sent in
 *     the `Authorization: signature="..."` header
 *   - No timestamp/nonce required by Identomat (per HMAC doc)
 *
 * All requests are wrapped with a 15s timeout. Errors include the raw
 * response body so we can surface real Identomat reject messages back to
 * the merchant rather than a generic "verification failed".
 */

// Result codes returned from /result/. The webhook flow can additionally
// emit `ADDITIONAL_INFORMATION_REQUESTED`, but the REST result endpoint
// is documented to return only the four below. We treat unknown values
// the same as MANUAL_CHECK (let an admin sort it out).
export type IdentomatResultCode =
  | 'APPROVED'
  | 'REJECTED'
  | 'MANUAL_CHECK'
  | 'IN_PROGRESS';

export interface IdentomatResult {
  result: IdentomatResultCode;
  live?: boolean;
  similarity?: number;       // 0..1, face-to-document match score
  document_type?: string;
  person?: Record<string, unknown>;  // Identomat-extracted fields (name, DOB, etc.)
  reject_reason?: { value: string; description: string };
  questionnaires?: unknown[];
  // Allow extra fields — Identomat may add new keys we want to preserve
  // for the admin panel without our types blocking.
  [key: string]: unknown;
}

interface BeginSessionParams {
  /** 'BUSINESS' picks the KYB config; 'INDIVIDUAL' picks the KYC config. */
  entityType: 'BUSINESS' | 'INDIVIDUAL';
  /**
   * Our merchantId. NOTE: we don't currently send this to Identomat —
   * `client_user_id` isn't an accepted body field on the legacy
   * /external-api/begin/ endpoint (only on the new camelCase endpoint).
   * Kept in the type for future migration to the new endpoint, and
   * because the field is used as an internal binding key when we look
   * up the merchant by sessionId on /check-result.
   */
  clientUserId: string;
  /** Absolute URL Identomat redirects the user to after the flow. Pre-computed by the caller so it's custom-domain-aware. */
  returnUrl: string;
  /** Optional UI language; defaults to 'en'. */
  language?: string;
}

interface BeginSessionResult {
  sessionToken: string;
  widgetUrl: string;
}

/**
 * Read & validate env vars. Throws (not just warns) if any are missing —
 * failing fast at the boundary is better than a 500 deep inside a route.
 *
 * We trim() every value because Railway's env-var UI commonly stores
 * pasted secrets with a trailing newline or space, which would corrupt
 * the HMAC key and make Identomat reject the signature with their
 * generic "wrong-parameters" error.
 */
function readEnv() {
  const apiBase = (process.env.IDENTOMAT_API_BASE
    ?? 'https://widget.identomat.com/external-api').trim();
  const companyKey = process.env.IDENTOMAT_COMPANY_KEY?.trim();
  const secretKey = process.env.IDENTOMAT_SECRET_KEY?.trim();
  const kycConfigId = process.env.IDENTOMAT_KYC_CONFIG_ID?.trim();
  const kybConfigId = process.env.IDENTOMAT_KYB_CONFIG_ID?.trim();

  if (!companyKey || !secretKey || !kycConfigId || !kybConfigId) {
    throw new Error(
      'Identomat env not configured. Required: IDENTOMAT_COMPANY_KEY, '
        + 'IDENTOMAT_SECRET_KEY, IDENTOMAT_KYC_CONFIG_ID, IDENTOMAT_KYB_CONFIG_ID. '
        + 'IDENTOMAT_API_BASE defaults to https://widget.identomat.com/external-api.',
    );
  }
  logEnvOnce(companyKey, secretKey, kycConfigId, kybConfigId);
  return { apiBase, companyKey, secretKey, kycConfigId, kybConfigId };
}

// One-shot diagnostic so Railway logs show env-var lengths on first use.
// If any length differs from what we measured locally (companyKey=65,
// secretKey=128, config_ids=24 each), there's hidden whitespace in
// Railway's stored value.
let _envLogged = false;
function logEnvOnce(ck: string, sk: string, kyc: string, kyb: string) {
  if (_envLogged) return;
  _envLogged = true;
  console.log(
    `[identomat] env loaded: companyKey.len=${ck.length} secretKey.len=${sk.length} `
      + `kycConfigId.len=${kyc.length} kybConfigId.len=${kyb.length}`,
  );
}

/** HMAC-SHA256 over the raw JSON body, base64-encoded (per Identomat HMAC docs). */
function signBody(secretKey: string, rawBody: string): string {
  return crypto.createHmac('sha256', secretKey).update(rawBody).digest('base64');
}

/**
 * Verify Identomat's response signature.
 *
 * Per docs.identomat.com, Identomat signs successful response bodies the
 * same way we sign requests: `Authorization: signature="<base64-hmac>"`.
 * Verifying gives defence-in-depth on top of TLS — catches a compromised
 * intermediary that strips/modifies a response.
 *
 * "Unsuccessful requests do not include an authorization header" — so we
 * only verify on 2xx responses. Returns true if signature matches OR if
 * the response is unsigned (Identomat omits it on errors, and some
 * endpoints may not sign responses yet — fail-open until we know which
 * endpoints sign).
 *
 * Uses crypto.timingSafeEqual to avoid leaking signature bytes via timing.
 */
function verifyResponseSignature(
  secretKey: string,
  rawBody: string,
  authorizationHeader: string | null,
): boolean {
  if (!authorizationHeader) return true; // unsigned response — fail-open per docs
  // Header format: `signature="<base64>"` — extract the value between quotes.
  const match = authorizationHeader.match(/^\s*signature\s*=\s*"([^"]+)"\s*$/);
  if (!match) {
    console.warn('[identomat] response authorization header has unexpected format:', authorizationHeader);
    return false;
  }
  const claimed = match[1];
  const expected = signBody(secretKey, rawBody);
  try {
    const a = Buffer.from(claimed, 'base64');
    const b = Buffer.from(expected, 'base64');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * POST a body to an Identomat endpoint with HMAC signature.
 * Returns parsed JSON, or throws with the raw response text on non-2xx.
 *
 * Wire format: `application/x-www-form-urlencoded`. The API reference
 * example at docs.identomat.com uses `curl -F` (multipart form data)
 * and our JSON attempts kept returning `wrong-parameters` even with
 * the documented minimum body. Form-urlencoded is the "standard
 * request" path for HMAC signing (single HMAC over body, no chaining
 * like multipart needs). All values here are simple strings so the
 * URLSearchParams encoding is sufficient.
 */
async function identomatPost<T = unknown>(
  apiBase: string,
  secretKey: string,
  path: string,
  body: Record<string, string>,
): Promise<T> {
  const raw = new URLSearchParams(body).toString();
  const signature = signBody(secretKey, raw);
  const url = `${apiBase}${path}`;

  // Verbose diagnostic: log the EXACT bytes we sign + the resulting
  // signature, with company_key redacted. Comparable byte-for-byte
  // against my local terminal probe (which gets 200 OK with the same
  // credentials). If signature differs for the same body, Node's
  // HMAC isn't matching Python's — pointing to a hidden char in the
  // env. If signature matches but Identomat still 400s, the bytes are
  // being modified between Railway and Identomat. Remove once /begin/
  // succeeds in production.
  const redactedBody = raw.replace(
    /company_key=[^&]+/,
    `company_key=${(body.company_key ?? '').slice(0, 8)}…(${(body.company_key ?? '').length})`,
  );
  console.log(`[identomat] ${path} wire-body length=${raw.length} body=${redactedBody}`);
  console.log(`[identomat] ${path} signature=${signature}`);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        // Note the literal quotes around the signature value — that's
        // the documented `Authorization: signature="<sig>"` shape.
        Authorization: `signature="${signature}"`,
      },
      body: raw,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Identomat ${path} network error: ${msg}`);
  }

  // Diagnostic log so Railway can show us what Identomat returned for
  // the first real-world call. Trim to 400 chars to avoid log flooding.
  console.log(
    `[identomat] ${path} → ${res.status} ${res.statusText}`,
    `(auth-header=${res.headers.get('authorization') ? 'present' : 'absent'})`,
  );

  // /begin/ may return a bare session_token string OR a JSON envelope.
  // Read as text first, then attempt JSON.
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Identomat ${path} returned ${res.status}: ${text.slice(0, 500)}`,
    );
  }

  // Verify Identomat's response signature on the raw bytes. Note: the
  // docs say successful responses include `Authorization: signature="..."`
  // but it's not yet clear which endpoints actually do — some installs
  // don't sign /begin/ at all. To avoid breaking integration on a wire
  // format we haven't fully verified end-to-end, log a warning on
  // mismatch but DON'T throw. Re-tighten to throw once a real session
  // confirms Identomat signs the endpoints we hit. TLS still provides
  // transport integrity in the meantime.
  const authHeader = res.headers.get('authorization');
  if (authHeader && !verifyResponseSignature(secretKey, text, authHeader)) {
    console.warn(
      `[identomat] ${path} response signature did not verify — `
        + `possible tampering, secret_key drift, or signing-format mismatch. `
        + `Continuing because TLS provides transport integrity; investigate if this persists.`,
    );
  }

  // Empty body is valid for some endpoints; default to {}.
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // Bare string response (e.g. /begin/ may return just the token).
    return text.trim().replace(/^"|"$/g, '') as unknown as T;
  }
}

/**
 * Step 1 of Identomat's 3-step flow: create a new verification session.
 *
 * Returns the session_token plus a fully-formed widget URL ready to
 * redirect the user to.
 *
 * Picks the configId based on entityType (BUSINESS → KYB, INDIVIDUAL → KYC).
 *
 * The caller is responsible for computing `returnUrl` to point at the
 * right host (custom domain or rift.ge) — see /api/merchants/verification/begin.
 */
export async function beginSession(params: BeginSessionParams): Promise<BeginSessionResult> {
  const env = readEnv();
  const configId = params.entityType === 'BUSINESS' ? env.kybConfigId : env.kycConfigId;

  // Body fields per legacy /external-api/begin/ spec. Docs explicitly
  // say the "smallest setup" is just company_key + config_id; flags are
  // OPTIONAL and may be rejected with "wrong-parameters" when combined
  // with config_id (the config already carries return_url / language as
  // dashboard settings). We omit flags here and rely on the dashboard-
  // level Return URL (set to https://rift.ge/verification/return on
  // both KYC + KYB configs). Per-session custom-domain return URLs are
  // a v1.1 nice-to-have — verified custom-domain merchants who land on
  // rift.ge after Identomat get auto-routed to their domain by the
  // dashboard layout's existing handoff guard.
  //
  // We do NOT send `client_user_id` — that field is only accepted by
  // the new camelCase /begin endpoint; including it on legacy yields
  // `"argumentError": "wrong-parameters"`. We map back to the merchant
  // via verificationSessionId stored at claim time instead.
  const body = {
    company_key: env.companyKey,
    config_id: configId,
  };
  // Log the body shape for production diagnostics — company_key is
  // redacted to its prefix only. Remove this log line once we have
  // a confirmed-working /begin/ call.
  console.log(
    `[identomat] /begin/ request:`,
    JSON.stringify({
      ...body,
      company_key: body.company_key
        ? `${body.company_key.slice(0, 8)}…(${body.company_key.length})`
        : '(unset)',
    }),
  );

  type BeginResponse = string | { session_token?: string; id?: string };
  const parsed = await identomatPost<BeginResponse>(
    env.apiBase,
    env.secretKey,
    '/begin/',
    body,
  );

  // Identomat docs example shows the response can be either a bare string
  // or a JSON object with `session_token` (legacy) / `id` (current API).
  let sessionToken: string | undefined;
  if (typeof parsed === 'string') sessionToken = parsed;
  else if (parsed && typeof parsed === 'object') {
    sessionToken = parsed.session_token ?? parsed.id;
  }

  if (!sessionToken) {
    throw new Error(`Identomat /begin/ returned no session token: ${JSON.stringify(parsed)}`);
  }

  return {
    sessionToken,
    widgetUrl: `https://widget.identomat.com/?session_token=${encodeURIComponent(sessionToken)}`,
  };
}

/**
 * Step 3 of Identomat's 3-step flow: fetch the final result for a session.
 *
 * Safe to call multiple times — Identomat returns `result: 'IN_PROGRESS'`
 * if the session hasn't finished yet, and the same final value once it has.
 *
 * NOTE on result case: Identomat's docs say the result enum values are
 * UPPERCASE (APPROVED / REJECTED / MANUAL_CHECK / IN_PROGRESS), but the
 * actual API returns LOWERCASE ('approved', etc.). We normalize here so
 * every downstream consumer can compare against uppercase consistently.
 *
 * Used both by the polling page (/api/merchants/verification/check-result)
 * and the worker recovery cron (catches users who close the browser
 * mid-flow).
 */
/**
 * Identity comparison: merchant-typed (from /onboarding) vs Identomat-
 * extracted (from the verified ID document). Used after Identomat returns
 * APPROVED to decide whether to auto-set verifiedAt or flag the session
 * for admin review.
 *
 * Strict equality on objective fields — these cannot legitimately differ
 * if it's the same person:
 *   - personalNumber     (e.g. Georgian 11-digit personal number)
 *   - idNumber        (the document number on the ID itself)
 *   - dateOfBirth     (canonical date)
 *
 * Soft equality on names — normalized for case + diacritics, and compared
 * against BOTH the latin (`first_name`) and local-script (`local_first_name`)
 * forms Identomat returns. Common transliterations (e.g. "David" typed
 * vs "DAVIT" on a Georgian ID) still flag as mismatches because the
 * spellings genuinely differ; admin decides whether to accept.
 *
 * Skips any field the merchant didn't fill in (typed value missing) —
 * so partial profiles don't get false-positive mismatches. The strict
 * fields are required at /onboarding so this only matters for legacy
 * data or admin re-issuances.
 */
/**
 * Has the user actually submitted data to Identomat, or are they still
 * mid-widget? Identomat's `result.result` field is too coarse — it
 * stays IN_PROGRESS both while the user is filling the form AND while
 * Identomat is processing the submission. We need to know "user has
 * finished their part" so we don't restart a session that's just
 * waiting on Identomat's internal review.
 *
 * Signals that the user has submitted (any one is sufficient):
 *  - childSessions[]: non-empty — KYB user has triggered the legal-rep
 *    KYC step, which only happens after the company-text form
 *  - person: populated — Identomat extracted ID/face data, only after
 *    the user submitted ID documents (KYC)
 *  - id_card_front / id_card_back: populated — same signal as person
 *    but at the raw document level
 *  - face_images > 0 — face liveness completed (KYC)
 *
 * Used by /begin's pre-claim check to decide between "resume widget"
 * (mid-flow) and "redirect to /verification/return for waiting"
 * (submitted, awaiting Identomat decision). Also surfaced to UI
 * components (/pending-approval, dashboard banner) to drive the
 * "Awaiting Verification Result" copy.
 */
export function hasSubmittedAtIdentomat(result: IdentomatResult): boolean {
  // Terminal states always count as submitted
  const code = String(result.result ?? '').toUpperCase();
  if (code === 'APPROVED' || code === 'REJECTED' || code === 'MANUAL_CHECK') return true;
  // KYB: any child session = past the form
  const childSessions = (result as { childSessions?: unknown[] }).childSessions;
  if (Array.isArray(childSessions) && childSessions.length > 0) return true;
  // KYC: extracted person data means ID was scanned + parsed
  const person = result.person;
  if (person && typeof person === 'object' && Object.keys(person).length > 0) return true;
  const idFront = (result as { id_card_front?: Record<string, unknown> }).id_card_front;
  if (idFront && typeof idFront === 'object' && Object.keys(idFront).length > 0) return true;
  const idBack = (result as { id_card_back?: Record<string, unknown> }).id_card_back;
  if (idBack && typeof idBack === 'object' && Object.keys(idBack).length > 0) return true;
  const faceImages = (result as { face_images?: number }).face_images;
  if (typeof faceImages === 'number' && faceImages > 0) return true;
  return false;
}

/**
 * Combine parent + child statuses for KYB into a single effective
 * decision. Rule: any REJECTED ⇒ REJECTED (no admin override). Any
 * MANUAL_CHECK ⇒ MANUAL_CHECK. Both APPROVED ⇒ APPROVED. Otherwise
 * IN_PROGRESS (still waiting).
 *
 * Before: parent APPROVED + child REJECTED was treated as MANUAL_CHECK
 * via a synthetic `kybChildSession` mismatch — admin could still
 * manually verify, which is wrong (the legal rep's KYC was rejected,
 * so the merchant should be REJECTED outright, not held for human
 * override).
 *
 * KYC (INDIVIDUAL) uses parent code directly — pass undefined as
 * childCode.
 */
export type IdentomatCombinedStatus = 'APPROVED' | 'REJECTED' | 'MANUAL_CHECK' | 'IN_PROGRESS';

export function combineIdentomatStatus(
  parentCode: string | null | undefined,
  childCode: string | null | undefined,
): IdentomatCombinedStatus {
  const p = String(parentCode ?? '').toUpperCase();
  const c = String(childCode ?? '').toUpperCase();
  // Any rejection in the chain → overall rejected
  if (p === 'REJECTED' || c === 'REJECTED') return 'REJECTED';
  // Any manual check → overall manual check
  if (p === 'MANUAL_CHECK' || c === 'MANUAL_CHECK') return 'MANUAL_CHECK';
  // Empty / missing codes count as "still processing" — the session
  // hasn't returned a definitive state yet. Distinct from a genuine
  // unknown code (e.g. Identomat adds a new state we haven't mapped),
  // which should route to admin review instead of silent IN_PROGRESS.
  const stillProcessing = (code: string) => code === 'IN_PROGRESS' || code === '';

  // KYC (INDIVIDUAL) — only parent matters. Caller passes undefined
  // for childCode to signal "no child"; an empty string from a failed
  // child fetch is a different case (handled in the KYB branch below).
  if (childCode === undefined || childCode === null) {
    if (p === 'APPROVED') return 'APPROVED';
    if (stillProcessing(p)) return 'IN_PROGRESS';
    // Parent returned a code we don't recognize (e.g. new Identomat
    // state). Default to MANUAL_CHECK so a human eyeballs the row
    // instead of silently auto-approving or looping forever.
    return 'MANUAL_CHECK';
  }

  // KYB (BUSINESS) — both parent and child must be APPROVED to verify
  if (p === 'APPROVED' && c === 'APPROVED') return 'APPROVED';
  // Either side still processing → wait
  if (stillProcessing(p) || stillProcessing(c)) return 'IN_PROGRESS';
  // Both terminal-ish but not both APPROVED — only way to get here
  // is an unknown code on one or both sides (REJECTED + MANUAL_CHECK
  // are already handled above). Route to admin.
  return 'MANUAL_CHECK';
}

export interface IdentityMismatch {
  field:
    | 'personalNumber'
    | 'idNumber'
    | 'dateOfBirth'
    | 'firstName'
    | 'lastName'
    // KYB-only: company name extracted from Identomat (parent.name) vs
    // merchant.businessName. Soft because casing/abbreviation drift is
    // normal ("CLARSEN GEORGIA LLC" vs "Clarsen Georgia, LLC").
    | 'businessName'
    // KYB-only sentinel: the legal rep's KYC sub-session couldn't be
    // fetched, was missing, or wasn't APPROVED itself. Always strict —
    // we don't want the parent's APPROVED to be enough on its own. The
    // admin panel shows this as a distinct row so it's not confused
    // with a real businessName mismatch.
    | 'kybChildSession';
  typed: string;
  extracted: string;
  severity: 'strict' | 'soft';
}

/**
 * KYB-only: compare merchant.businessName against the company name
 * Identomat extracted (parent-session `name` field). Soft mismatch only,
 * since legitimate variations (LLC vs LLC., comma placement, casing)
 * are normal. Admin verifies whether the diff is just formatting.
 *
 * Returns at most one mismatch — pushed onto the same array that
 * compareIdentity returns, so the admin panel renders them all in one
 * table.
 */
export function compareCompanyName(
  typedBusinessName: string | null | undefined,
  extractedName: string | null | undefined,
): IdentityMismatch[] {
  if (!typedBusinessName || !extractedName) return [];
  const norm = (s: string) =>
    s.normalize('NFKD')
      .replace(new RegExp("[\u0300-\u036f]","g"), '')
      .toLowerCase()
      // Strip common entity suffix punctuation so "LLC", "LLC.", " LLC,"
      // don't trigger false positives. Letters/digits/spaces only.
      .replace(/[.,;:'"()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  if (norm(typedBusinessName) === norm(extractedName)) return [];
  return [{
    field: 'businessName',
    typed: typedBusinessName,
    extracted: extractedName,
    severity: 'soft',
  }];
}

export function compareIdentity(
  typed: {
    firstName?: string | null;
    lastName?: string | null;
    dateOfBirth?: Date | string | null;
    idNumber?: string | null;
    personalNumber?: string | null;
  },
  extracted: Record<string, unknown> | null | undefined,
): IdentityMismatch[] {
  const out: IdentityMismatch[] = [];
  if (!extracted) return out;

  const get = (k: string) => {
    const v = extracted[k];
    return typeof v === 'string' ? v : null;
  };

  // ── Strict checks: personalNumber, idNumber, dateOfBirth ──────────────
  const extPersonal = get('personal_number');
  if (typed.personalNumber && extPersonal && typed.personalNumber.trim() !== extPersonal.trim()) {
    out.push({
      field: 'personalNumber',
      typed: typed.personalNumber,
      extracted: extPersonal,
      severity: 'strict',
    });
  }

  const extDoc = get('document_number');
  if (typed.idNumber && extDoc) {
    // Document numbers are often case-insensitive (e.g. Georgian IDs
    // mix letters and digits — "16IA90591"). Compare uppercase.
    if (typed.idNumber.replace(/\s/g, '').toUpperCase()
        !== extDoc.replace(/\s/g, '').toUpperCase()) {
      out.push({
        field: 'idNumber',
        typed: typed.idNumber,
        extracted: extDoc,
        severity: 'strict',
      });
    }
  }

  // DOB comparison — typed is Date|string, extracted is ISO string
  // (`birthday_time` field, e.g. "1996-08-05T00:00:00.000Z"). Compare
  // the date portion (YYYY-MM-DD) only.
  const extDobIso = get('birthday_time') ?? get('birthday');
  if (typed.dateOfBirth && extDobIso) {
    const typedDob = typed.dateOfBirth instanceof Date
      ? typed.dateOfBirth.toISOString().slice(0, 10)
      : String(typed.dateOfBirth).slice(0, 10);
    // birthday_time is ISO; birthday is "8/5/1996" style. Try ISO first.
    let extDob = '';
    try {
      extDob = new Date(extDobIso).toISOString().slice(0, 10);
    } catch {
      extDob = String(extDobIso);
    }
    if (typedDob !== extDob) {
      out.push({
        field: 'dateOfBirth',
        typed: typedDob,
        extracted: extDob,
        severity: 'strict',
      });
    }
  }

  // ── Soft checks: firstName, lastName (against both latin + local) ──
  // Normalize: NFKD-decompose to split diacritics, strip combining marks,
  // lowercase, trim. So "Davít " → "davit", "JOHN" → "john".
  const norm = (s: string) =>
    s.normalize('NFKD').replace(new RegExp("[\u0300-\u036f]","g"), '').toLowerCase().trim();

  if (typed.firstName) {
    const t = norm(typed.firstName);
    const latin = get('first_name');
    const local = get('local_first_name');
    const matches =
      (latin && norm(latin) === t)
      || (local && norm(local) === t);
    if (!matches && (latin || local)) {
      out.push({
        field: 'firstName',
        typed: typed.firstName,
        extracted: [latin, local].filter(Boolean).join(' / '),
        severity: 'soft',
      });
    }
  }
  if (typed.lastName) {
    const t = norm(typed.lastName);
    const latin = get('last_name');
    const local = get('local_last_name');
    const matches =
      (latin && norm(latin) === t)
      || (local && norm(local) === t);
    if (!matches && (latin || local)) {
      out.push({
        field: 'lastName',
        typed: typed.lastName,
        extracted: [latin, local].filter(Boolean).join(' / '),
        severity: 'soft',
      });
    }
  }

  return out;
}

/**
 * Redis-backed cache for fetchSessionResult, keyed by session token.
 *
 * Why: the /verification/return polling page hits /check-result every
 * 3 seconds. Each call to /check-result invokes fetchSessionResult; for
 * BUSINESS verifications, /check-result also fetches the legal-rep
 * child session via this same function. Without the cache, an
 * authenticated merchant aggressively polling would generate ~40
 * Identomat /result/ calls per minute (20 polls × 2 fetches for KYB).
 *
 * Redis (NOT process-local Map): every caller — /check-result polling,
 * /begin's pre-claim peek, worker cron, AND any future horizontally-
 * scaled Next.js instance — shares the same 10-second TTL. Without
 * Redis sharing, /begin pre-check would always miss the cache that
 * /check-result populated (different Map instance), and a multi-
 * instance Next.js setup would pay duplicate Identomat costs across
 * its replicas.
 *
 * Stale-result risk: if Identomat transitions IN_PROGRESS → APPROVED
 * during the 10-second window, /check-result might return 'pending'
 * for one extra cycle. That's fine — the next poll picks up the new
 * value. The cache expiry is a strict upper bound on staleness.
 *
 * Fail-open: any Redis error (read or write) falls back to a direct
 * fetch. Correctness doesn't depend on the cache; it's purely a cost
 * optimization. The DB-level optimistic-lock predicate + the cross-
 * process verification-lock cover double-finalization concerns.
 */
const RESULT_CACHE_TTL_SEC = 10;
const RESULT_CACHE_KEY_PREFIX = 'identomat:result:cache:';

let cacheRedis: Redis | null = null;
function getCacheRedis(): Redis {
  if (!cacheRedis) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL must be set for Identomat result cache');
    cacheRedis = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableReadyCheck: false,
      lazyConnect: true,
    });
  }
  return cacheRedis;
}

export async function fetchSessionResult(sessionToken: string): Promise<IdentomatResult> {
  const cacheKey = RESULT_CACHE_KEY_PREFIX + sessionToken;

  // Cache read (best-effort)
  try {
    const cached = await getCacheRedis().get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as IdentomatResult;
      } catch {
        // Corrupt cache value — silently re-fetch.
      }
    }
  } catch (err) {
    console.error('[identomat] cache read failed (fall-through to fetch):',
      err instanceof Error ? err.message : err);
  }

  const env = readEnv();
  const raw = await identomatPost<IdentomatResult>(env.apiBase, env.secretKey, '/result/', {
    company_key: env.companyKey,
    session_token: sessionToken,
  });
  // Normalize the result enum to uppercase. Cast through unknown because
  // the raw response can legitimately have lowercase values that don't
  // match our IdentomatResultCode union.
  if (raw && typeof raw === 'object' && 'result' in raw && typeof raw.result === 'string') {
    (raw as { result: string }).result = raw.result.toUpperCase();
  }

  // Cache write (best-effort)
  try {
    await getCacheRedis().set(cacheKey, JSON.stringify(raw), 'EX', RESULT_CACHE_TTL_SEC);
  } catch (err) {
    console.error('[identomat] cache write failed (continuing):',
      err instanceof Error ? err.message : err);
  }

  return raw;
}

/**
 * Force-evict the cached /result/ payload for a session. Used by the
 * Identomat webhook handler when a session-change event fires: we know
 * Identomat-side state has just changed, so any cached snapshot is
 * stale and the next fetcher (worker tick or /check-result poll)
 * should hit Identomat for fresh data.
 *
 * Fail-open: returns silently on Redis error. Cache will expire
 * naturally within 10s anyway, so a failed eviction means slightly
 * delayed propagation, not incorrect data.
 */
export async function invalidateResultCache(sessionToken: string): Promise<void> {
  try {
    await getCacheRedis().del(RESULT_CACHE_KEY_PREFIX + sessionToken);
  } catch (err) {
    console.error('[identomat] cache invalidate failed (continuing):',
      err instanceof Error ? err.message : err);
  }
}
