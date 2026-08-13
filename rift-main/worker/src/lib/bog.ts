// BOG (Bank of Georgia) Business Online API client.
// Used for automatic billing payment reconciliation.
//
// Auth: OAuth 2.0 client_credentials flow.
// Base URL: https://api.businessonline.ge/api
// Docs: https://api.bog.ge/docs/en/bonline/introduction

const BOG_AUTH_URL =
  'https://account.bog.ge/auth/realms/bog/protocol/openid-connect/token';
const BOG_API_BASE = 'https://api.businessonline.ge/api';
const HTTP_TIMEOUT = 15_000;

// ─── Types ───

export interface BogActivity {
  Id: number;
  DocKey: number;
  DocNo: string;
  PostDate: string;
  ValueDate: string;
  EntryType: string; // PMD=domestic, PMI=foreign, COM=fee
  EntryComment: string;
  EntryCommentEn: string;
  Nomination: string; // Transfer purpose — our matching field
  Credit: number;
  Debit: number;
  Amount: number;
  AmountBase: number;
  PayerName: string;
  PayerInn: string;
  Sender: BogParty;
  Beneficiary: BogParty;
}

export interface BogStatementResponse {
  Id: number; // Statement ID — needed for pagination
  Count: number; // Total record count across all pages
  Records: BogStatementRecord[];
}

export interface BogStatementRecord {
  EntryId: number;
  DocumentKey: number;
  EntryDate: string;
  EntryDocumentNumber: string;
  EntryAccountNumber: string;
  EntryAmountDebit: number;
  EntryAmountDebitBase: number;
  EntryAmountCredit: number;
  EntryAmountCreditBase: number;
  EntryAmountBase: number;
  EntryAmount: number;
  EntryComment: string;
  DocumentProductGroup: string;
  DocumentValueDate: string;
  SenderDetails: BogParty;
  BeneficiaryDetails: BogParty;
  DocumentNomination: string; // Transfer purpose — our matching field (different key than todayactivities!)
  DocumentInformation: string;
  DocumentPayerName: string;
  DocumentPayerInn: string;
  DocComment: string;
  DocumentSourceAmount: number;
  DocumentSourceCurrency: string;
  DocumentDestinationAmount: number;
  DocumentDestinationCurrency: string;
  DocumentReceiveDate: string;
}

export interface BogParty {
  Name: string;
  Inn: string;
  AccountNumber: string;
  BankCode: string;
  BankName: string;
}

export interface BogBalance {
  AvailableBalance: number;
  CurrentBalance: number;
}

// ─── Token cache ───

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  // Return cached token if still valid (with 60s safety margin)
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.token;
  }

  const clientId = process.env.BOG_CLIENT_ID;
  const clientSecret = process.env.BOG_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('[BOG] Missing BOG_CLIENT_ID or BOG_CLIENT_SECRET');
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString(
    'base64',
  );

  const res = await fetch(BOG_AUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`[BOG] Token request failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
  };

  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };

  return cachedToken.token;
}

// ─── Helpers ───

async function bogGet<T>(path: string): Promise<T> {
  const token = await getAccessToken();
  const url = `${BOG_API_BASE}${path}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`[BOG] GET ${path} failed (${res.status}): ${text}`);
  }

  return (await res.json()) as T;
}

// ─── Public API ───

/**
 * Retrieve all activities for the current day on the given account.
 * Useful for near-real-time incoming transfer detection.
 */
export async function getTodayActivities(
  accountNumber: string,
  currency: string,
): Promise<BogActivity[]> {
  return bogGet<BogActivity[]>(
    `/documents/todayactivities/${encodeURIComponent(accountNumber)}/${encodeURIComponent(currency)}`,
  );
}

/**
 * Generate a statement for a date range (max 1000 records in first page).
 * Returns statement ID + count for pagination.
 */
export async function getStatementV2(
  accountNumber: string,
  currency: string,
  startDate: string,
  endDate: string,
): Promise<BogStatementResponse> {
  return bogGet<BogStatementResponse>(
    `/statement/v2/${encodeURIComponent(accountNumber)}/${encodeURIComponent(currency)}/${startDate}/${endDate}`,
  );
}

/**
 * Fetch a page of statement records (1000 per page, sequential pages only).
 */
export async function getStatementPage(
  accountNumber: string,
  currency: string,
  statementId: number,
  page: number,
): Promise<BogStatementRecord[]> {
  return bogGet<BogStatementRecord[]>(
    `/statement/v2/${encodeURIComponent(accountNumber)}/${encodeURIComponent(currency)}/${statementId}/${page}`,
  );
}

/**
 * Get current and available balance for an account.
 */
export async function getAccountBalance(
  accountNumber: string,
  currency: string,
): Promise<BogBalance> {
  return bogGet<BogBalance>(
    `/accounts/${encodeURIComponent(accountNumber)}/${encodeURIComponent(currency)}`,
  );
}
