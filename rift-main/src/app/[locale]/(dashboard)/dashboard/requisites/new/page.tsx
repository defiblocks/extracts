'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { Link } from '@/i18n/routing';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { ChevronLeft, Check, X, Plus, Trash2, ChevronDown, ChevronUp, AlertTriangle, Lock, Users } from 'lucide-react';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { ELIGIBLE_RAILS_BY_CURRENCY, RAIL_LIMITS, RAIL_TO_PROVIDER } from '@/lib/whitebit-rail-fees';

type FiatCurrency = 'USD' | 'EUR' | 'GEL';
type CryptoAsset = 'ETH' | 'MATIC' | 'USDC' | 'USDT' | 'TRX';
type Network = 'ETHEREUM' | 'POLYGON' | 'TRON';

// Fallback used only before /api/invoices/available-pairs responds (the API is
// the source of truth and is env-filtered). Ethereum is omitted here too — it's
// not yet end-to-end tested, so it's hidden everywhere. ETH is Ethereum-only, so
// it's dropped as well. (Re-enable on the server via ETHEREUM_ENABLED=true.)
const FALLBACK_VALID_ASSET_NETWORK: Record<CryptoAsset, Network[]> = {
  ETH: [],
  MATIC: ['POLYGON'],
  USDC: ['POLYGON'],
  USDT: ['POLYGON', 'TRON'],
  TRX: ['TRON'],
};

const FIAT_CURRENCIES: Array<{ value: FiatCurrency; label: string }> = [
  { value: 'USD', label: 'USD - US Dollar' },
  { value: 'EUR', label: 'EUR - Euro' },
  { value: 'GEL', label: 'GEL - Georgian Lari' },
];

const ASSETS: Array<{ value: CryptoAsset; label: string }> = [
  { value: 'USDC', label: 'USDC' },
  { value: 'USDT', label: 'USDT' },
  { value: 'MATIC', label: 'MATIC' },
  { value: 'TRX', label: 'TRX' },
  // ETH omitted — Ethereum is disabled (untested). Re-add with ETHEREUM_ENABLED.
];

const NETWORKS: Array<{ value: Network; label: string }> = [
  { value: 'POLYGON', label: 'Polygon' },
  { value: 'TRON', label: 'TRON' },
  // Ethereum omitted — not yet end-to-end tested. Re-add with ETHEREUM_ENABLED.
];

type AvailablePairsResponse = {
  assets: Array<{ value: CryptoAsset; label: string; networks: Network[] }>;
  currencies: Array<{ value: FiatCurrency; label: string }>;
  networks: Array<{ value: Network; label: string }>;
  providers?: Array<{ id: string; name: string; displayName: string; conversionEnabled?: boolean }>;
  settlementCurrency?: FiatCurrency;
};

interface CustomFieldDef {
  key: string;
  label: string;
}

interface SetupStatus {
  hasExchangeAccount: boolean;
  hasDomainVerified: boolean;
  emailVerified: boolean;
  agentOnline: boolean;
  twoFactorEnabled: boolean;
  vaultConfigured: boolean;
  // Verification gate (Phase 1 manual / Phase 2 Identomat).
  // accountVerified=false → invoice creation blocked by server (403);
  // surface a banner so users see the block before hitting submit.
  accountVerified: boolean;
  verificationSubmitted: boolean; // submitted but admin not yet verified
  // Tracker version-skew guard. False → the tracker is out of date and the
  // server blocks creation (a new RIFT + old tracker can stick payments).
  agentUpToDate: boolean;
  agentVersion?: string | null;
  latestAgentVersion?: string | null;
  isReady: boolean;
}

interface ProviderQuote {
  providerId: string;
  providerName: string;
  providerDisplayName: string;
  source: 'server' | 'agent';
  targetAsset: string | null;
  cryptoAmount: string | null;
  exchangeRate: number | null;
  minDeposit: string | null;
  expiresAt: string | null;
  quoteTtlSeconds?: number | null;
  estimatedNetworkFee?: number | null;
  estimatedNetworkFeeAsset?: string | null;
  networkFeeWarning?: string | null;
  error?: string;
}

function formatCryptoAmountForDisplay(asset: CryptoAsset, valueStr: string): string {
  const n = Number(valueStr);
  if (!Number.isFinite(n)) return valueStr;

  // Match the server-side display decimals so the preview closely matches the final invoice.
  // The locked invoice amount is always computed server-side at creation time.
  const decimals =
    asset === 'ETH' ? 5 :
    2; // USDC/USDT/MATIC/TRX

  // Avoid scientific notation for small values.
  return n.toFixed(decimals);
}

export default function NewInvoicePage() {
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const [isCheckingSetup, setIsCheckingSetup] = useState(true);
  const [availablePairs, setAvailablePairs] = useState<AvailablePairsResponse | null>(null);
  // Live NBG official rates (X → GEL; GEL is implicitly 1) for the
  // "show equivalent in…" preview under the amount field. null until loaded.
  const [nbgRates, setNbgRates] = useState<Record<string, number> | null>(null);
  // Which currency the equivalent is shown/entered in (the secondary picker).
  // Always different from the main fiatCurrency; reset when main changes.
  const [previewCurrency, setPreviewCurrency] = useState<FiatCurrency>('GEL');
  // The amount in the secondary currency. Editable — typing here
  // back-calculates the main amount. Kept mirrored from the main amount
  // otherwise. The ref guards the mirror effect from re-rounding what the
  // user is actively typing in the secondary input.
  const [secondaryAmount, setSecondaryAmount] = useState('');
  const secondaryDrivingRef = useRef(false);

  const [formData, setFormData] = useState({
    // 'fixed' (default): merchant locks asset+network now.
    // 'customer_choice': customer picks at checkout; invoice is created
    // with null crypto fields. Same expiry window as fixed mode.
    assetPickerMode: 'fixed' as 'fixed' | 'customer_choice',
    fiatAmount: '',
    fiatCurrency: 'USD' as FiatCurrency,
    cryptoAsset: 'USDC' as CryptoAsset,
    network: 'POLYGON' as Network,
    providerId: '',
    name: '',
    description: '',
    customerEmail: '',
    expiryMinutes: '60',
    customerName: '',
    customerPhone: '',
    // Auto-IBAN payout (M4): when null at submit, the dispatch query
    // skips this invoice and funds stay at the exchange. Either the
    // global toggle is off OR no IBAN exists for the chosen currency.
    targetBeneficiaryId: null as string | null,
  });

  /**
   * Bank-account list fetched once on mount. The picker is only shown if
   * the merchant has bank-transfer enabled for the selected provider AND
   * has at least one beneficiary matching the resulting fiat currency.
   * Otherwise the form silently sends `targetBeneficiaryId: null` (= hold
   * at exchange), which is also the default.
   */
  const [beneficiaries, setBeneficiaries] = useState<Array<{
    id: string;
    rail: string;
    ibanLast4: string;
    nickname: string | null;
    isDefaultForRail: boolean;
  }>>([]);
  const [bankTransferEnabled, setBankTransferEnabled] = useState<Record<string, boolean>>({});

  // Custom fields state
  const [customFieldDefs, setCustomFieldDefs] = useState<CustomFieldDef[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, string>>({});
  const [canManageSettings, setCanManageSettings] = useState(false);
  const [addingField, setAddingField] = useState(false);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [addFieldLoading, setAddFieldLoading] = useState(false);

  // Counterparty section starts collapsed — most invoices don't need it.
  // Auto-expand when any counterparty field already has a value.
  const [counterpartyOpen, setCounterpartyOpen] = useState(false);

  const [quotes, setQuotes] = useState<ProviderQuote[]>([]);
  const [quotesError, setQuotesError] = useState('');
  const [isLoadingQuotes, setIsLoadingQuotes] = useState(false);
  const quotesRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quotesFetchAbortRef = useRef<AbortController | null>(null);
  const latestQuoteParamsKeyRef = useRef<string>('');
  const fetchQuotesRef = useRef<(() => void) | null>(null);
  const lastGoodQuotesRef = useRef<Record<string, ProviderQuote[]>>({});

  useEffect(() => {
    checkAccountSetup();
    // Fetch the merchant's bank-account allowlist + per-provider bank-
    // transfer toggle. Failure is non-fatal — the form just renders with
    // an empty list, and invoices fall back to "funds stay at exchange".
    fetch('/api/merchants/beneficiaries', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) {
          setBeneficiaries(data.beneficiaries ?? []);
          setBankTransferEnabled(data.bankTransferEnabled ?? {});
        }
      })
      .catch(() => {});
    fetch('/api/invoices/available-pairs', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.assets && data?.currencies && data?.networks) {
          setAvailablePairs(data as AvailablePairsResponse);
          setFormData((prev) => {
            const next = { ...prev };
            const ap = data as AvailablePairsResponse;
            // Default to the merchant's settlement currency, falling back to first available
            const preferred = ap.settlementCurrency;
            if (preferred && ap.currencies.some((c) => c.value === preferred)) {
              next.fiatCurrency = preferred;
            } else if (ap.currencies.length > 0 && !ap.currencies.some((c) => c.value === next.fiatCurrency)) {
              next.fiatCurrency = ap.currencies[0].value;
            }
            const assetEntry = ap.assets.find((a) => a.value === next.cryptoAsset) ?? ap.assets[0];
            if (assetEntry) {
              next.cryptoAsset = assetEntry.value;
              if (!assetEntry.networks.includes(next.network)) {
                next.network = assetEntry.networks[0];
              }
            }
            return next;
          });
        }
      })
      .catch(() => {});

    // Re-check agent online status every 30s so the form disables when agent goes offline
    const agentCheckInterval = setInterval(() => {
      checkAccountSetup();
    }, 30_000);
    return () => clearInterval(agentCheckInterval);
  }, []);

  const validAssetNetwork: Record<CryptoAsset, Network[]> = useMemo(() => {
    if (availablePairs?.assets?.length) {
      const m = {} as Record<CryptoAsset, Network[]>;
      for (const a of availablePairs.assets) m[a.value] = a.networks;
      return m;
    }
    return FALLBACK_VALID_ASSET_NETWORK;
  }, [availablePairs]);

  const fiatCurrencies = availablePairs?.currencies?.length ? availablePairs.currencies : FIAT_CURRENCIES;
  const assets = availablePairs?.assets?.length ? availablePairs.assets : ASSETS;
  const networks = availablePairs?.networks?.length ? availablePairs.networks : NETWORKS;

  const checkAccountSetup = async () => {
    try {
      const merchantRes = await fetch('/api/merchants/me');

      let hasExchangeAccount = false;
      let hasDomainVerified = false;
      let emailVerified = false;
      let agentOnline = false;
      let agentUpToDate = true; // fail-open default (server is the real gate)
      let agentVersion: string | null = null;
      let latestAgentVersion: string | null = null;
      let twoFactorEnabled = false;
      let vaultConfigured = false;
      let accountVerified = false;
      let verificationSubmitted = false;

      if (!merchantRes.ok) {
        // A transient failure here makes the page falsely render the
        // "account not configured" setup screen. Log the real reason so the
        // next occurrence is diagnosable from devtools (server-side cause is
        // captured in the merchants_me.error audit log).
        const bodySnippet = await merchantRes.text().then((t) => t.slice(0, 200)).catch(() => '(unreadable)');
        console.error(`[setup-check] /api/merchants/me failed: HTTP ${merchantRes.status} — ${bodySnippet}`);
      }
      if (merchantRes.ok) {
        const merchant = await merchantRes.json();
        hasExchangeAccount = !!merchant.hasVaspAccount;
        hasDomainVerified = !!merchant.customDomain && !!merchant.domainVerified;
        emailVerified = !!merchant.emailVerified;
        agentOnline = !!merchant.agentOnline;
        agentUpToDate = merchant.agentUpToDate !== false; // default true when field absent
        agentVersion = merchant.agentVersion ?? null;
        latestAgentVersion = merchant.latestAgentVersion ?? null;
        twoFactorEnabled = !!merchant.twoFactorEnabled;
        vaultConfigured = !!merchant.vaultEnabled;
        accountVerified = !!merchant.verifiedAt;
        verificationSubmitted = !!merchant.verificationLocked;
        // Custom fields
        setCanManageSettings(!!merchant.canManageSettings);
        const defs: CustomFieldDef[] = Array.isArray(merchant.invoiceCustomFields) ? merchant.invoiceCustomFields : [];
        setCustomFieldDefs(defs);
        // Initialize values for any new fields (preserve existing values)
        setCustomFieldValues((prev) => {
          const next = { ...prev };
          for (const f of defs) {
            if (!(f.key in next)) next[f.key] = '';
          }
          // Remove values for deleted fields
          for (const k of Object.keys(next)) {
            if (!defs.some((d) => d.key === k)) delete next[k];
          }
          return next;
        });
      }

      setSetupStatus({
        hasExchangeAccount,
        hasDomainVerified,
        emailVerified,
        agentOnline,
        twoFactorEnabled,
        vaultConfigured,
        accountVerified,
        verificationSubmitted,
        agentUpToDate,
        agentVersion,
        latestAgentVersion,
        // Account must be both verified AND have all other setup. The server
        // returns 403 NOT_VERIFIED if accountVerified=false, so isReady
        // must include it. agentUpToDate is included because the server blocks
        // creation when the tracker is out of date (version-skew guard).
        isReady: accountVerified && hasExchangeAccount && hasDomainVerified && emailVerified && agentOnline && agentUpToDate && twoFactorEnabled && vaultConfigured,
      });
    } catch (err) {
      console.error('Failed to check account setup:', err);
      setSetupStatus({
        hasExchangeAccount: false,
        hasDomainVerified: false,
        emailVerified: false,
        agentOnline: false,
        twoFactorEnabled: false,
        vaultConfigured: false,
        accountVerified: false,
        verificationSubmitted: false,
        agentUpToDate: true, // don't false-alarm "outdated" on a transient fetch error
        agentVersion: null,
        latestAgentVersion: null,
        isReady: false,
      });
    } finally {
      setIsCheckingSetup(false);
    }
  };

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => {
    const { name, value } = e.target;

    setFormData((prev) => {
      const next = { ...prev, [name]: value };

      // Hard-stop typing past the bank-payout rail maximum: clamp the
      // value to the max instead of letting an impossible amount sit in
      // the field. (Below-minimum can't be blocked while typing — "2"
      // is a prefix of "25" — so that side is a red message + disabled
      // submit instead.)
      if (name === 'fiatAmount' && prev.targetBeneficiaryId) {
        const rail = beneficiaries.find((b) => b.id === prev.targetBeneficiaryId)?.rail;
        const limits = rail ? RAIL_LIMITS[rail] : undefined;
        if (limits && value !== '' && parseFloat(value) > limits.max.toNumber()) {
          next.fiatAmount = limits.max.toString();
        }
      }

      if (name === 'cryptoAsset') {
        const asset = value as CryptoAsset;
        const allowedNetworks = validAssetNetwork[asset] ?? FALLBACK_VALID_ASSET_NETWORK[asset];
        if (!allowedNetworks.includes(prev.network)) {
          next.network = allowedNetworks[0];
        }
      }

      return next;
    });
  };

  const estimateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Auto-pick the merchant's default-for-currency beneficiary on
   * mount and when currency changes. Without a "Hold at exchange"
   * UI option, the picker always renders with one of the eligible
   * beneficiaries selected (default if available, otherwise first).
   *
   * targetBeneficiaryId can still end up null when:
   *   - the global bank-transfer toggle is off → picker hidden
   *   - the merchant has no beneficiary for this fiat currency yet
   * In both cases the form submits null and the server's dispatch
   * query (`targetBeneficiaryId: { not: null }`) skips it cleanly →
   * funds sit at the exchange for manual withdrawal.
   */
  // bankTransferEnabled is keyed by provider NAME (lowercase, e.g.
  // "whitebit"), but formData.providerId stores the DB id (a cuid).
  // Resolve the name from the quotes list to look up the toggle.
  const selectedProviderName = useMemo(() => {
    return quotes.find((q) => q.providerId === formData.providerId)?.providerName.toLowerCase() ?? '';
  }, [quotes, formData.providerId]);
  useEffect(() => {
    const pickerVisible = selectedProviderName ? !!bankTransferEnabled[selectedProviderName] : false;
    if (!pickerVisible) {
      // Picker is hidden — clear any stale targetBeneficiaryId carried
      // over from a previous provider/currency combination.
      setFormData((p) =>
        p.targetBeneficiaryId === null ? p : { ...p, targetBeneficiaryId: null },
      );
      return;
    }
    // Scope by BOTH currency and the selected provider (audit M5): a GEL
    // beneficiary on WhiteBIT and one on Coinmania are both currency-eligible,
    // but only the current provider's rail can actually pay out — showing the
    // other would let the merchant pick a bank account that 400s at submit.
    const allowed = (ELIGIBLE_RAILS_BY_CURRENCY[formData.fiatCurrency] ?? []).filter(
      (rail) => RAIL_TO_PROVIDER[rail] === selectedProviderName,
    );
    setFormData((p) => {
      const current = p.targetBeneficiaryId
        ? beneficiaries.find((b) => b.id === p.targetBeneficiaryId)
        : null;
      // Keep the current pick if it's still eligible for the new
      // currency. Otherwise pre-select the default-for-currency, then
      // fall back to the first matching beneficiary, then null when
      // there's no eligible match.
      if (!current || !allowed.includes(current.rail)) {
        const defaultForCurrency = beneficiaries.find(
          (b) => allowed.includes(b.rail) && b.isDefaultForRail,
        );
        const firstEligible = beneficiaries.find((b) => allowed.includes(b.rail));
        return { ...p, targetBeneficiaryId: defaultForCurrency?.id ?? firstEligible?.id ?? null };
      }
      return p;
    });
  }, [formData.fiatCurrency, selectedProviderName, beneficiaries, bankTransferEnabled]);

  // Quote params include targetBeneficiaryId — when the merchant picks
  // a different bank account the displayed crypto amount must refresh
  // so it matches the locked rate at submit. (PayUnicard's free rail
  // vs Hash Bank's 0.1% would otherwise show stale.)
  const quoteParamsKey = `${formData.fiatAmount}|${formData.fiatCurrency}|${formData.cryptoAsset}|${formData.network}|${formData.targetBeneficiaryId ?? ''}`;
  const fetchQuotes = useCallback(async () => {
    const requestKey = quoteParamsKey;
    const amount = parseFloat(formData.fiatAmount);
    if (!amount || amount <= 0) {
      setQuotes([]);
      setQuotesError('');
      if (quotesRefreshTimerRef.current) {
        clearTimeout(quotesRefreshTimerRef.current);
        quotesRefreshTimerRef.current = null;
      }
      if (quotesFetchAbortRef.current) {
        quotesFetchAbortRef.current.abort();
        quotesFetchAbortRef.current = null;
      }
      return;
    }

    setIsLoadingQuotes(true);
    setQuotesError('');
    try {
      // Abort any in-flight quote fetch: switching asset/network quickly should not
      // let an older response overwrite the latest selection.
      if (quotesFetchAbortRef.current) {
        quotesFetchAbortRef.current.abort();
      }
      const controller = new AbortController();
      quotesFetchAbortRef.current = controller;

      const res = await fetch('/api/exchange/quotes', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          fiatAmount: amount,
          fiatCurrency: formData.fiatCurrency,
          cryptoAsset: formData.cryptoAsset,
          network: formData.network,
          // Send the picked beneficiary so the server bakes the
          // rail's withdraw fee into the displayed crypto amount.
          // Without this the displayed rate would be ~0.1% off the
          // locked rate at submit time.
          targetBeneficiaryId: formData.targetBeneficiaryId,
        }),
      });

      const data = await res.json().catch(() => ({}));
      // If the user changed inputs while this request was in flight, ignore the result.
      if (latestQuoteParamsKeyRef.current !== requestKey) {
        return;
      }

      if (!res.ok) {
        setQuotes([]);
        setQuotesError(data.error || 'Failed to fetch quotes');
        return;
      }

      const q: ProviderQuote[] = data.quotes ?? [];
      // Merge with last known good quotes to prevent flicker:
      // Coinmania quotes can expire between agent publish cycles. If we briefly
      // receive an "expired/missing" response, keep the last good values while
      // we refresh again in the background.
      const prev = lastGoodQuotesRef.current[requestKey] ?? [];
      const prevByProviderId = new Map(prev.map((x) => [x.providerId, x]));

      const merged: ProviderQuote[] = q.map((next) => {
        if (next.source !== 'agent') return next;

        const prevQ = prevByProviderId.get(next.providerId);
        if (!prevQ?.cryptoAmount || prevQ.source !== 'agent' || prevQ.error) return next;

        const transient =
          typeof next.error === 'string' && next.error.includes('No quote available');

        if (!transient) return next;

        // Keep previous numbers, but mark as updating so user doesn't think it's final.
        return {
          ...prevQ,
          error: 'Updating…',
        };
      });

      setQuotes(merged);

      // Store last-good values (per param key) for flicker-free rendering.
      // Keep rows that have numbers even if we are currently "Updating…" (so we don't oscillate
      // between "Quote expired" and "Updating…" for fast-expiring agent quotes).
      lastGoodQuotesRef.current[requestKey] = merged.filter(
        (x) => !!x.cryptoAmount && (!x.error || x.error === 'Updating…')
      );

      // If the selected provider is no longer valid (expired/disabled), clear it so we can re-pick.
      const selected = merged.find((x) => x.providerId === formData.providerId) || null;
      const selectedDisabled = !!formData.providerId && (!selected || !selected.cryptoAmount || (!!selected.error && selected.error !== 'Updating…'));
      if (selectedDisabled) {
        setFormData((prev) => ({ ...prev, providerId: '' }));
      }

      // Default selection: choose the lowest cryptoAmount among valid quotes.
      if (!formData.providerId || selectedDisabled) {
        const best = merged
          .filter((x) => x.cryptoAmount && !x.error)
          .sort((a, b) => parseFloat(a.cryptoAmount!) - parseFloat(b.cryptoAmount!))[0];
        if (best) {
          setFormData((prev) => ({ ...prev, providerId: best.providerId }));
        }
      }

      // Continuous refresh scheduling:
      // - If any agent quote is missing/expired, refresh soon.
      // - If an agent quote has an expiresAt, refresh shortly before it expires.
      // This prevents "Quote expired" from getting stuck and avoids hard refreshes.
      const now = Date.now();
      const agentQuotes = merged.filter((x) => x.source === 'agent');
      const hasBadAgentQuote = agentQuotes.some((x) =>
        !x.expiresAt || (!!x.error && x.error !== 'Updating…')
      );
      const nextExpiryMs = agentQuotes
        .map((x) => (x.expiresAt ? Date.parse(x.expiresAt) : NaN))
        .filter((t) => Number.isFinite(t))
        .reduce<number | null>((min, t) => (min === null ? t : Math.min(min, t)), null);

      // Default refresh: keep quotes reasonably fresh even for server-source providers.
      let delay = 10_000;
      if (hasBadAgentQuote) {
        delay = 1_250;
      } else if (nextExpiryMs !== null) {
        // Refresh 750ms before earliest expiry, clamped.
        delay = Math.max(750, Math.min(10_000, nextExpiryMs - now - 750));
      }

      if (quotesRefreshTimerRef.current) {
        clearTimeout(quotesRefreshTimerRef.current);
        quotesRefreshTimerRef.current = null;
      }
      const keyAtSchedule = requestKey;
      quotesRefreshTimerRef.current = setTimeout(() => {
        quotesRefreshTimerRef.current = null;
        if (latestQuoteParamsKeyRef.current === keyAtSchedule) {
          fetchQuotesRef.current?.();
        }
      }, delay);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      // Keep last shown quotes on transient failures to avoid UI flicker.
      setQuotesError('Failed to fetch quotes');
    } finally {
      setIsLoadingQuotes(false);
    }
  }, [formData.fiatAmount, formData.fiatCurrency, formData.cryptoAsset, formData.network, formData.providerId, formData.targetBeneficiaryId, quoteParamsKey]);

  useEffect(() => {
    latestQuoteParamsKeyRef.current = quoteParamsKey;
  }, [quoteParamsKey]);

  // In customer_choice mode the quote rows aren't rendered, so the provider
  // radio that normally sets providerId doesn't fire. Auto-select the first
  // available provider so the form has a valid providerId at submit time.
  useEffect(() => {
    if (formData.assetPickerMode !== 'customer_choice') return;
    if (formData.providerId) return;
    const first = availablePairs?.providers?.[0];
    if (first?.id) {
      setFormData((p) => (p.providerId ? p : { ...p, providerId: first.id }));
    }
  }, [formData.assetPickerMode, formData.providerId, availablePairs]);

  useEffect(() => {
    fetchQuotesRef.current = () => { fetchQuotes().catch(() => {}); };
  }, [fetchQuotes]);

  // Fetch NBG GEL rate for the chosen non-GEL currency (USD or EUR) so we can
  // display "≈ X GEL" below the amount input. Cached on the server, so this
  // hits NBG at most once per cache window.
  //
  // Important: clear the previous rate FIRST so a stale value can't be paired
  // with a different currency label (e.g. switching USD→EUR briefly showed
  // "1 EUR = 2.6607 GEL"). The display hides until the new rate arrives.
  // Fetch all NBG official rates once. The form derives any pair locally,
  // so this never needs to refetch on currency change. One retry covers a
  // cold-instance 502 right after a deploy (before the NBG cache warms).
  useEffect(() => {
    let cancelled = false;
    const load = async (attempt: number): Promise<void> => {
      try {
        const r = await fetch('/api/exchange-rates/nbg');
        if (cancelled) return;
        if (r.ok) {
          const d = await r.json();
          if (!cancelled && d && d.rates && typeof d.rates === 'object') {
            setNbgRates(d.rates as Record<string, number>);
          }
          return;
        }
        if (attempt === 0 && !cancelled) setTimeout(() => { if (!cancelled) void load(1); }, 1500);
      } catch {
        if (attempt === 0 && !cancelled) setTimeout(() => { if (!cancelled) void load(1); }, 1500);
      }
    };
    void load(0);
    return () => { cancelled = true; };
  }, []);


  useEffect(() => {
    if (estimateTimerRef.current) clearTimeout(estimateTimerRef.current);
    if (!setupStatus?.isReady) return;

    estimateTimerRef.current = setTimeout(() => {
      fetchQuotes();
    }, 400);

    return () => {
      if (estimateTimerRef.current) clearTimeout(estimateTimerRef.current);
    };
  }, [setupStatus?.isReady, fetchQuotes]);

  useEffect(() => {
    return () => {
      if (quotesRefreshTimerRef.current) {
        clearTimeout(quotesRefreshTimerRef.current);
        quotesRefreshTimerRef.current = null;
      }
      if (quotesFetchAbortRef.current) {
        quotesFetchAbortRef.current.abort();
        quotesFetchAbortRef.current = null;
      }
    };
  }, []);

  // ── Currency-equivalent preview (secondary "show in" picker) ──
  // NBG rate of 1 unit of `cur` in GEL. GEL is the base (1). Returns null
  // for a currency we have no NBG rate for (so the preview hides cleanly).
  const rateToGel = (cur: FiatCurrency): number | null =>
    cur === 'GEL' ? 1 : (nbgRates?.[cur] ?? null);
  // Currencies offered in the secondary picker = all fiats minus the main
  // (always 2 entries).
  const previewOptions = (['GEL', 'USD', 'EUR'] as FiatCurrency[]).filter(
    (c) => c !== formData.fiatCurrency,
  );
  // Effective preview currency, derived at render so the <select> value is
  // always a valid option. If the stored choice equals the main currency
  // (e.g. main switched onto it) fall back to the first option — but the
  // stored choice is preserved, so it reappears when it's valid again.
  const effectivePreview: FiatCurrency = previewOptions.includes(previewCurrency)
    ? previewCurrency
    : previewOptions[0];
  const mainToGel = rateToGel(formData.fiatCurrency);
  const previewToGel = rateToGel(effectivePreview);
  // Conversion factor: 1 {main} = X {preview}, via GEL as the bridge.
  const previewFactor =
    mainToGel !== null && previewToGel !== null && previewToGel !== 0
      ? mainToGel / previewToGel
      : null;
  // USD↔EUR has no NBG-published direct rate — it's derived through GEL.
  const previewIsCrossRate =
    formData.fiatCurrency !== 'GEL' && effectivePreview !== 'GEL';

  // Mirror the main amount into the secondary input whenever the main
  // amount or the conversion changes — but NOT when the change came from
  // the user typing in the secondary field (ref guard), so we never
  // re-round mid-keystroke.
  useEffect(() => {
    if (secondaryDrivingRef.current) {
      secondaryDrivingRef.current = false;
      return;
    }
    const n = parseFloat(formData.fiatAmount);
    if (previewFactor !== null && formData.fiatAmount !== '' && !Number.isNaN(n)) {
      setSecondaryAmount((n * previewFactor).toFixed(2));
    } else {
      setSecondaryAmount('');
    }
  }, [formData.fiatAmount, previewFactor]);

  // Typing in the secondary input back-calculates the main amount — the
  // requisite is always denominated in the main currency.
  const handleSecondaryAmountChange = (raw: string) => {
    setSecondaryAmount(raw);
    secondaryDrivingRef.current = true;
    if (raw === '') {
      setFormData((p) => ({ ...p, fiatAmount: '' }));
      return;
    }
    const n = parseFloat(raw);
    if (previewFactor !== null && previewFactor !== 0 && !Number.isNaN(n)) {
      setFormData((p) => ({ ...p, fiatAmount: (n / previewFactor).toFixed(2) }));
    }
  };

  const selectedQuote = quotes.find((q) => q.providerId === formData.providerId) || null;
  const dustThreshold = parseFloat(getDustThreshold(formData.cryptoAsset));
  const dustError =
    selectedQuote?.cryptoAmount && parseFloat(selectedQuote.cryptoAmount) < dustThreshold
      ? `Amount converts to ~${selectedQuote.cryptoAmount} ${formData.cryptoAsset}, below the minimum ${dustThreshold} ${formData.cryptoAsset}.`
      : null;

  const minDepositError =
    !dustError && selectedQuote?.minDeposit && selectedQuote?.cryptoAmount
      ? parseFloat(selectedQuote.cryptoAmount) < parseFloat(selectedQuote.minDeposit)
        ? `Amount converts to ~${selectedQuote.cryptoAmount} ${formData.cryptoAsset}, below the ${selectedQuote.minDeposit} ${formData.cryptoAsset} exchange minimum.`
        : null
      : null;

  // Rail min/max guard — mirrors the server's checkGrossWithinRail gate,
  // which only fires when a bank payout will actually happen (beneficiary
  // pinned + provider conversion on; the bank-transfer toggle is implied
  // by the picker being visible). The live Payunicard rails have zero
  // withdraw fee, so the typed amount IS the gross withdrawal amount.
  const selectedBeneficiaryRail = formData.targetBeneficiaryId
    ? beneficiaries.find((b) => b.id === formData.targetBeneficiaryId)?.rail ?? null
    : null;
  const conversionOnForSelected =
    (availablePairs?.providers ?? []).find((p) => p.id === formData.providerId)?.conversionEnabled !== false;
  const railLimits =
    selectedBeneficiaryRail && conversionOnForSelected ? RAIL_LIMITS[selectedBeneficiaryRail] : undefined;
  const amountForRail = parseFloat(formData.fiatAmount);
  const railLimitError =
    railLimits && formData.fiatAmount && !Number.isNaN(amountForRail)
      ? amountForRail < railLimits.min.toNumber()
        ? `Bank payout to the selected account needs at least ${railLimits.min.toNumber()} ${formData.fiatCurrency}. Increase the amount or unselect the bank account.`
        : amountForRail > railLimits.max.toNumber()
          ? `Bank payout to the selected account allows at most ${railLimits.max.toNumber().toLocaleString()} ${formData.fiatCurrency}.`
          : null
      : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError('');

    try {
      const isCustomerChoice = formData.assetPickerMode === 'customer_choice';
      const response = await fetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assetPickerMode: formData.assetPickerMode,
          fiatAmount: parseFloat(formData.fiatAmount),
          fiatCurrency: formData.fiatCurrency,
          // Omit crypto fields in customer_choice mode — pick endpoint fills them.
          ...(isCustomerChoice
            ? {}
            : {
                cryptoAsset: formData.cryptoAsset,
                network: formData.network,
              }),
          vaspProviderId: formData.providerId,
          name: formData.name || undefined,
          description: formData.description || undefined,
          customerEmail: formData.customerEmail || undefined,
          expiryMinutes: parseInt(formData.expiryMinutes),
          customerName: formData.customerName || undefined,
          customerPhone: formData.customerPhone || undefined,
          // Custom field values (only non-empty)
          ...(() => {
            const filled: Record<string, string> = {};
            for (const [k, v] of Object.entries(customFieldValues)) {
              if (v) filled[k] = v;
            }
            return Object.keys(filled).length > 0 ? { customFields: filled } : {};
          })(),
          // Auto-IBAN payout — null when no eligible IBAN exists for
          // the chosen currency OR when the global bank-transfer toggle
          // is off. Server's dispatch query filters those out so funds
          // stay at the exchange for manual withdrawal.
          targetBeneficiaryId: formData.targetBeneficiaryId,
        }),
      });

      // Parse defensively: infra-level failures (proxy timeouts, gateway
      // errors, dropped connections) return non-JSON bodies. Don't let the
      // parse throw into the generic catch — surface the HTTP status so the
      // failure is diagnosable, and warn that the requisite may still exist
      // (the server may have completed creation even if the response died).
      let data: { id?: string; error?: string } | null = null;
      try {
        data = await response.json();
      } catch {
        setError(
          `Server returned an invalid response (HTTP ${response.status}). ` +
          'The requisite may still have been created — check the requisites list before retrying.'
        );
        return;
      }
      if (!response.ok) {
        setError(data?.error || `Failed to create requisites (HTTP ${response.status})`);
        // Stale beneficiary self-heal: if the server rejected because
        // the picked bank account no longer exists (deleted in DeFi
        // Tracker between page mount and submit), refresh the list and
        // clear the picker so the next submit doesn't fail the same way.
        const errMsg: string = String(data?.error ?? '').toLowerCase();
        if (errMsg.includes('bank account') || errMsg.includes('beneficiary')) {
          // Best-effort reload — don't block the submit error display.
          fetch('/api/merchants/beneficiaries')
            .then((r) => r.ok ? r.json() : null)
            .then((d) => {
              if (d?.beneficiaries) setBeneficiaries(d.beneficiaries);
            })
            .catch(() => {});
          setFormData((p) => ({ ...p, targetBeneficiaryId: null }));
        }
        return;
      }

      if (!data?.id) {
        setError(`Created, but the server response is missing the requisite id (HTTP ${response.status}). Check the requisites list.`);
        return;
      }
      router.push(`/dashboard/requisites/${data.id}`);
    } catch (err) {
      // Pure network-level failure (fetch rejected before any response).
      console.error('[create-requisite] network failure:', err);
      setError('Network error — could not reach the server. The requisite may still have been created; check the requisites list before retrying.');
    } finally {
      setIsLoading(false);
    }
  };

  const isReady = !!setupStatus?.isReady;
  const showBeneficiaryPicker = selectedProviderName ? !!bankTransferEnabled[selectedProviderName] : false;
  // Scope eligible bank accounts by currency AND provider (audit M5) so a
  // dual-exchange merchant only sees accounts this provider can pay out to.
  const allowedRails = (ELIGIBLE_RAILS_BY_CURRENCY[formData.fiatCurrency] ?? []).filter(
    (rail) => RAIL_TO_PROVIDER[rail] === selectedProviderName,
  );
  const eligibleBeneficiaries = beneficiaries.filter((b) => allowedRails.includes(b.rail));
  const hasCounterpartyInfo = !!(formData.customerName || formData.customerEmail || formData.customerPhone);
  const hasCustomFieldValues = Object.values(customFieldValues).some((v) => v && v.trim());
  // Auto-expand Counterparty when there's anything to fill in or look at:
  // populated info, populated custom values, or any custom-field definitions
  // (so the merchant doesn't have to open the panel to discover them).
  const counterpartySectionOpen =
    counterpartyOpen || hasCounterpartyInfo || hasCustomFieldValues || customFieldDefs.length > 0;

  const submitDisabled =
    !formData.fiatAmount ||
    !formData.providerId ||
    // Rail limits apply in both picker modes — the server rejects the
    // creation before quoting, so block here regardless of assetPickerMode.
    !!railLimitError ||
    (formData.assetPickerMode === 'fixed' &&
      (!!dustError ||
        !!minDepositError ||
        (selectedQuote ? !selectedQuote.cryptoAmount || !!selectedQuote.error : true)));

  // Setup-checklist entries — single source of truth so the card is just a map.
  const setupItems: Array<{ ok: boolean; title: string; ok_desc: string; bad_desc: string }> = setupStatus
    ? [
        {
          ok: setupStatus.accountVerified,
          title: 'Account verification',
          ok_desc: 'Verified — account approved for transactions',
          bad_desc: setupStatus.verificationSubmitted
            ? 'Pending review — your profile is being verified by our team'
            : 'Required — complete your profile and submit for verification',
        },
        {
          ok: setupStatus.hasDomainVerified,
          title: 'Custom domain',
          ok_desc: 'Verified — checkout served on your domain',
          bad_desc: 'Required — set up and verify a custom domain',
        },
        {
          ok: setupStatus.hasExchangeAccount,
          title: 'Exchange provider',
          ok_desc: 'Configured — provider connected',
          bad_desc: 'Required — configure a provider in the DeFi Tracker',
        },
        {
          ok: setupStatus.twoFactorEnabled,
          title: 'Two-factor authentication',
          ok_desc: 'Enabled — account secured with 2FA',
          bad_desc: 'Required — enable 2FA in Settings → Security',
        },
        {
          ok: setupStatus.agentOnline,
          title: 'DeFi Tracker online',
          ok_desc: 'Online — quotes and forwarding available',
          bad_desc: 'Required — start the DeFi Tracker',
        },
        {
          ok: setupStatus.agentUpToDate,
          title: 'DeFi Tracker up to date',
          ok_desc: setupStatus.agentVersion
            ? `Up to date (v${setupStatus.agentVersion})`
            : 'Up to date',
          bad_desc: setupStatus.latestAgentVersion
            ? `Required — update the DeFi Tracker to v${setupStatus.latestAgentVersion}${setupStatus.agentVersion ? ` (running v${setupStatus.agentVersion})` : ''}. New requisites are blocked until it's current.`
            : 'Version check temporarily unavailable — please try again shortly, or contact support if it persists.',
        },
        {
          ok: setupStatus.vaultConfigured,
          title: 'Data vault',
          ok_desc: 'Configured — counterparty data encrypted in your DB',
          bad_desc: 'Required — set up your Data Vault in Settings → Data Vault',
        },
        {
          ok: setupStatus.emailVerified,
          title: 'Custom email',
          ok_desc: 'Verified — requisites emails sent from your domain',
          bad_desc: 'Required — configure email in Settings → Email',
        },
      ]
    : [];

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Page header */}
      <div className="flex items-start gap-4">
        <Link
          href="/dashboard/requisites"
          className="p-2 hover:bg-gray-light rounded-lg transition-colors mt-1"
        >
          <ChevronLeft className="w-5 h-5 text-gray-dark" />
        </Link>
        <div>
          <h1 className="text-3xl font-serif font-semibold text-black">New requisite</h1>
          <p className="text-sm text-gray mt-1">Generate a requisite link to share with your counterparty.</p>
        </div>
      </div>

      {isCheckingSetup && (
        <div className="flex items-center justify-center h-32">
          <div className="animate-spin w-6 h-6 border-2 border-primary border-t-transparent rounded-full" />
        </div>
      )}

      {!isCheckingSetup && setupStatus && !setupStatus.isReady && (
        <Card variant="elevated">
          <CardHeader>
            <CardTitle>Finish your account setup</CardTitle>
            <CardDescription>A few prerequisites before you can create requisites.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {setupItems.map((item) => (
                <div
                  key={item.title}
                  className={`flex items-start gap-3 p-3 rounded-lg border ${
                    item.ok ? 'bg-green-50/60 border-green-200' : 'bg-amber-50/60 border-amber-200'
                  }`}
                >
                  <div className={`mt-0.5 shrink-0 ${item.ok ? 'text-green-600' : 'text-amber-600'}`}>
                    {item.ok ? <Check className="w-5 h-5" /> : <X className="w-5 h-5" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className={`text-sm font-medium ${item.ok ? 'text-green-900' : 'text-amber-900'}`}>
                      {item.title}
                    </p>
                    <p className={`text-xs mt-0.5 ${item.ok ? 'text-green-700' : 'text-amber-700'}`}>
                      {item.ok ? item.ok_desc : item.bad_desc}
                    </p>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-5">
              <Link href="/dashboard/settings">
                <Button variant="primary">Open settings</Button>
              </Link>
            </div>
          </CardContent>
        </Card>
      )}

      {!isCheckingSetup && isReady && (
        <form onSubmit={handleSubmit} className="space-y-5">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
              <p className="text-sm text-red-700">{error}</p>
            </div>
          )}
          {/* ── 1. AMOUNT + EXPIRY ───────────────────────────────────────── */}
          <SectionCard
            number={1}
            title="Amount"
            subtitle="How much the counterparty needs to send you."
          >
            <div className="grid grid-cols-1 md:grid-cols-[1fr_140px_160px] gap-3">
              <Input
                label="Amount"
                name="fiatAmount"
                type="number"
                value={formData.fiatAmount}
                onChange={handleChange}
                placeholder="100"
                required
              />

              <div>
                <label className="block text-sm font-medium text-gray-dark mb-1.5">Currency</label>
                <select
                  name="fiatCurrency"
                  value={formData.fiatCurrency}
                  onChange={handleChange}
                  className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                >
                  {fiatCurrencies.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.value}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-dark mb-1.5">Expires in</label>
                <select
                  name="expiryMinutes"
                  value={formData.expiryMinutes}
                  onChange={handleChange}
                  className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                >
                  <option value="5">5 minutes</option>
                  <option value="15">15 minutes</option>
                  <option value="30">30 minutes</option>
                  <option value="60">1 hour</option>
                </select>
              </div>
            </div>
            {/* Equivalent amount in a second currency. Editable both ways —
                type in either field and the other back-calculates at NBG's
                official rate. The requisite is always created in the main
                currency above. */}
            {previewFactor !== null && (
              <div className="mt-3">
                <div className="grid grid-cols-1 md:grid-cols-[1fr_140px_160px] gap-3">
                  <Input
                    label="Equivalent (optional)"
                    type="number"
                    value={secondaryAmount}
                    onChange={(e) => handleSecondaryAmountChange(e.target.value)}
                    placeholder="0.00"
                  />
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">In currency</label>
                    <select
                      value={effectivePreview}
                      onChange={(e) => setPreviewCurrency(e.target.value as FiatCurrency)}
                      className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                      aria-label="Equivalent currency"
                    >
                      {previewOptions.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <div aria-hidden className="hidden md:block" />
                </div>
                <p className="text-xs text-gray mt-1.5">
                  1 {formData.fiatCurrency} = {previewFactor.toFixed(4)} {effectivePreview}
                  {previewIsCrossRate ? ' · NBG cross-rate via GEL' : ' · NBG rate'}
                </p>
              </div>
            )}
            {railLimits && (
              <p className="text-xs text-gray mt-1.5">
                Bank payout limits: min{' '}
                <span className="font-medium text-gray-dark">
                  {railLimits.min.toNumber()} {formData.fiatCurrency}
                </span>
                {' · '}max{' '}
                <span className="font-medium text-gray-dark">
                  {railLimits.max.toNumber().toLocaleString()} {formData.fiatCurrency}
                </span>
              </p>
            )}
            {railLimitError && (
              <div className="flex items-start gap-2 mt-2 p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>{railLimitError}</span>
              </div>
            )}
            <p className="text-xs text-gray mt-2">
              Late deposits are still detected for ~24h after expiry so you can choose to keep or refund.
            </p>
          </SectionCard>

          {/* ── 2. PAYMENT METHOD ────────────────────────────────────────── */}
          <SectionCard
            number={2}
            title="How will the counterparty send funds?"
            subtitle="Pick the exchange provider and decide whether you or the counterparty selects the crypto asset."
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <ModeChoice
                selected={formData.assetPickerMode === 'fixed'}
                icon={<Lock className="w-4 h-4" />}
                title="Lock asset now"
                desc="You pick a single asset and network. Counterparty sends exactly that."
                onClick={() =>
                  setFormData((p) => ({
                    ...p,
                    assetPickerMode: 'fixed',
                  }))
                }
              />
              <ModeChoice
                selected={formData.assetPickerMode === 'customer_choice'}
                icon={<Users className="w-4 h-4" />}
                title="Let counterparty choose"
                desc="Counterparty picks any supported asset/network at checkout."
                onClick={() =>
                  setFormData((p) => ({
                    ...p,
                    assetPickerMode: 'customer_choice',
                  }))
                }
              />
            </div>

            {/* Exchange provider — used by both modes. In fixed mode a quote
                radio also selects it (and a quote row is more informative
                than a plain name), so we only render this radio set in
                customer_choice mode. */}
            {formData.assetPickerMode === 'customer_choice' && (
              <div className="mt-5">
                <label className="block text-sm font-medium text-gray-dark mb-2">Exchange provider</label>
                {(availablePairs?.providers ?? []).length === 0 ? (
                  <p className="text-xs text-amber-700">
                    No exchange provider configured. Set one up in the DeFi Tracker first.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {(availablePairs?.providers ?? []).map((p) => (
                      <label
                        key={p.id}
                        className={`flex items-center gap-3 p-3 border rounded-lg cursor-pointer transition-colors ${
                          formData.providerId === p.id
                            ? 'border-primary bg-primary/5'
                            : 'border-gray-light bg-white hover:border-gray-dark/40'
                        }`}
                      >
                        <input
                          type="radio"
                          name="providerId"
                          value={p.id}
                          checked={formData.providerId === p.id}
                          onChange={(e) => setFormData((prev) => ({ ...prev, providerId: e.target.value }))}
                        />
                        <div className="flex-1">
                          <p className="text-sm font-medium text-black">{p.displayName}</p>
                          {p.conversionEnabled === false && (
                            <p className="text-xs text-amber-700 mt-0.5">
                              Auto-conversion off — funds stay as crypto at the exchange.
                            </p>
                          )}
                        </div>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Fixed-mode asset/network + live quote */}
            {formData.assetPickerMode === 'fixed' && (
              <div className="mt-5 space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Asset</label>
                    <select
                      name="cryptoAsset"
                      value={formData.cryptoAsset}
                      onChange={handleChange}
                      className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                    >
                      {assets.map((a) => (
                        <option key={a.value} value={a.value}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">Network</label>
                    <select
                      name="network"
                      value={formData.network}
                      onChange={handleChange}
                      className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                    >
                      {networks
                        .filter((n) =>
                          (validAssetNetwork[formData.cryptoAsset] ?? FALLBACK_VALID_ASSET_NETWORK[formData.cryptoAsset])?.includes(
                            n.value,
                          ),
                        )
                        .map((n) => (
                          <option key={n.value} value={n.value}>
                            {n.label}
                          </option>
                        ))}
                    </select>
                  </div>
                </div>

                {/* Live quote block — single card, all providers as compact rows */}
                <div className="rounded-xl border border-gray-light bg-gray-50/60 p-4">
                  <div className="flex items-center justify-between mb-3">
                    <p className="text-sm font-medium text-black">Live quote</p>
                    <p className="text-xs text-gray">
                      {!formData.fiatAmount
                        ? 'Enter an amount above'
                        : isLoadingQuotes && quotes.length === 0
                          ? 'Fetching…'
                          : quotes.length > 0
                            ? 'Refreshes automatically'
                            : ''}
                    </p>
                  </div>

                  {quotesError && quotes.length === 0 && (
                    <p className="text-xs text-red-700">{quotesError}</p>
                  )}

                  {quotes.length > 0 && (
                    <div className="space-y-2">
                      {quotes
                        .filter((q) => q.cryptoAmount && (!q.error || q.error === 'Updating…'))
                        .map((q) => {
                          const isSelected = formData.providerId === q.providerId;
                          const isUpdating = q.error === 'Updating…';
                          return (
                            <label
                              key={q.providerId}
                              className={`flex items-center gap-3 p-3 border rounded-lg cursor-pointer bg-white transition-colors ${
                                isSelected ? 'border-primary' : 'border-gray-light hover:border-gray-dark/40'
                              }`}
                            >
                              <input
                                type="radio"
                                name="providerId"
                                value={q.providerId}
                                checked={isSelected}
                                onChange={handleChange}
                              />
                              <div className="flex-1 min-w-0">
                                <div className="flex items-baseline justify-between gap-3">
                                  <span className="text-sm font-medium text-black truncate">{q.providerDisplayName}</span>
                                  <span className="font-mono text-sm font-semibold text-black">
                                    {q.cryptoAmount
                                      ? `${formatCryptoAmountForDisplay(formData.cryptoAsset, q.cryptoAmount)} ${formData.cryptoAsset}`
                                      : '—'}
                                  </span>
                                </div>
                                <p className="text-xs text-gray mt-0.5">
                                  {isUpdating
                                    ? 'Updating…'
                                    : q.source === 'agent'
                                      ? `Agent quote${q.quoteTtlSeconds != null && q.quoteTtlSeconds > 0 ? ` · ${q.quoteTtlSeconds}s left` : ''}`
                                      : 'Live server quote'}
                                </p>
                              </div>
                            </label>
                          );
                        })}
                    </div>
                  )}

                  {/* Combined inline status footer */}
                  {(dustError || minDepositError || (!dustError && !minDepositError && selectedQuote?.networkFeeWarning)) && (
                    <div className="mt-3">
                      {dustError && (
                        <p className="text-xs text-red-700 flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                          <span>{dustError}</span>
                        </p>
                      )}
                      {!dustError && minDepositError && (
                        <p className="text-xs text-amber-700 flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                          <span>{minDepositError}</span>
                        </p>
                      )}
                      {!dustError && !minDepositError && selectedQuote?.networkFeeWarning && (
                        <p className="text-xs text-amber-700 flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                          <span>{selectedQuote.networkFeeWarning}</span>
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </SectionCard>

          {/* ── 3. SETTLEMENT ────────────────────────────────────────────── */}
          {showBeneficiaryPicker && (
            <SectionCard
              number={3}
              title="Settlement"
              subtitle="Where the converted fiat should land."
            >
              {eligibleBeneficiaries.length === 0 ? (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" />
                  <p className="text-xs text-amber-800">
                    No bank account configured for {formData.fiatCurrency}. Funds will stay at the exchange after
                    conversion. Add an IBAN in DeFi Tracker → WhiteBIT settings.
                  </p>
                </div>
              ) : (
                <>
                  <label htmlFor="targetBeneficiaryId" className="block text-sm font-medium text-gray-dark mb-1.5">
                    Bank account
                  </label>
                  <select
                    id="targetBeneficiaryId"
                    name="targetBeneficiaryId"
                    value={formData.targetBeneficiaryId ?? ''}
                    onChange={(e) => setFormData((p) => ({ ...p, targetBeneficiaryId: e.target.value }))}
                    className="w-full px-3 py-2.5 border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                  >
                    {eligibleBeneficiaries.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.nickname ? `${b.nickname} — ` : ''}IBAN ending {b.ibanLast4}
                        {b.isDefaultForRail ? ' (default)' : ''}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray mt-2">
                    Auto-withdraw to this IBAN once the exchange completes conversion.
                  </p>
                </>
              )}
            </SectionCard>
          )}

          {/* ── 4. DETAILS ───────────────────────────────────────────────── */}
          <SectionCard
            number={showBeneficiaryPicker ? 4 : 3}
            title="Details"
            subtitle="Optional. Help yourself find this later and tell the counterparty what it's for."
          >
            <div className="space-y-4">
              <div>
                <Input
                  label="Internal name"
                  name="name"
                  value={formData.name}
                  onChange={handleChange}
                  placeholder="e.g. April requisite — Acme Co."
                />
                <p className="text-xs text-gray mt-1">
                  Only you see this. Auto-generated if blank.
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-dark mb-1.5">Description</label>
                <textarea
                  name="description"
                  value={formData.description}
                  onChange={handleChange}
                  placeholder="What is this requisite for?"
                  rows={2}
                  className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary resize-none"
                />
                <p className="text-xs text-gray mt-1">
                  Shown to the counterparty in the email and on the checkout page.
                </p>
              </div>
            </div>
          </SectionCard>

          {/* ── 5. COUNTERPARTY (collapsible) ────────────────────────────── */}
          <CollapsibleSection
            number={showBeneficiaryPicker ? 5 : 4}
            title="Counterparty"
            subtitle="Auto-send the requisite link by email, and optionally store who's sending."
            open={counterpartySectionOpen}
            onToggle={() => setCounterpartyOpen((v) => !v)}
            badge={
              hasCounterpartyInfo || hasCustomFieldValues
                ? hasCounterpartyInfo && formData.customerEmail
                  ? 'Will email requisite link'
                  : 'Saved to vault'
                : null
            }
          >
            <div className="space-y-4">
              <div>
                <Input
                  label="Email"
                  name="customerEmail"
                  type="email"
                  value={formData.customerEmail}
                  onChange={handleChange}
                  placeholder="counterparty@example.com"
                />
                <p className="text-xs text-gray mt-1">
                  We&apos;ll automatically send the requisite link to this address.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  label="Name"
                  name="customerName"
                  value={formData.customerName}
                  onChange={handleChange}
                  placeholder="John Doe"
                />
                <Input
                  label="Phone"
                  name="customerPhone"
                  type="tel"
                  value={formData.customerPhone}
                  onChange={handleChange}
                  placeholder="+1 555 000 0000"
                />
              </div>

              {/* Custom fields — merchant-defined extra metadata.
                  Lives here so it sits with the rest of the counterparty
                  context. The Counterparty section auto-opens whenever
                  there are defined custom fields so they're not hidden. */}
              {customFieldDefs.length > 0 && (
                <div className="space-y-3 pt-2 border-t border-gray-light">
                  {customFieldDefs.map((field) => (
                    <div key={field.key} className="flex items-end gap-2">
                      <div className="flex-1">
                        <Input
                          label={field.label}
                          value={customFieldValues[field.key] ?? ''}
                          onChange={(e) =>
                            setCustomFieldValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                          placeholder={field.label}
                        />
                      </div>
                      {canManageSettings && (
                        <button
                          type="button"
                          className="p-2.5 text-gray hover:text-red-600 transition-colors mb-0.5"
                          title={`Remove "${field.label}" field`}
                          onClick={async () => {
                            if (!confirm(`Remove "${field.label}" field? This affects all future requisites.`)) return;
                            try {
                              const res = await fetch('/api/merchants/invoice-fields', {
                                method: 'DELETE',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ key: field.key }),
                              });
                              if (res.ok) {
                                setCustomFieldDefs((prev) => prev.filter((f) => f.key !== field.key));
                                setCustomFieldValues((prev) => {
                                  const next = { ...prev };
                                  delete next[field.key];
                                  return next;
                                });
                              }
                            } catch {
                              /* ignore */
                            }
                          }}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Add custom field */}
              {canManageSettings && (
                <div>
                  {addingField ? (
                    <div className="flex items-end gap-2">
                      <div className="flex-1">
                        <Input
                          label="Field label"
                          value={newFieldLabel}
                          onChange={(e) => setNewFieldLabel(e.target.value)}
                          placeholder="e.g. Order Reference"
                          maxLength={100}
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              setAddingField(false);
                              setNewFieldLabel('');
                            }
                          }}
                        />
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        className="mb-0.5"
                        disabled={!newFieldLabel.trim() || addFieldLoading}
                        isLoading={addFieldLoading}
                        onClick={async () => {
                          if (!newFieldLabel.trim()) return;
                          setAddFieldLoading(true);
                          try {
                            const res = await fetch('/api/merchants/invoice-fields', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ label: newFieldLabel.trim() }),
                            });
                            if (res.ok) {
                              const data = await res.json();
                              setCustomFieldDefs((prev) => [...prev, { key: data.key, label: data.label }]);
                              setCustomFieldValues((prev) => ({ ...prev, [data.key]: '' }));
                              setAddingField(false);
                              setNewFieldLabel('');
                            } else {
                              const data = await res.json().catch(() => ({}));
                              setError(data.error || 'Failed to add field');
                            }
                          } catch {
                            setError('Failed to add field');
                          } finally {
                            setAddFieldLoading(false);
                          }
                        }}
                      >
                        <Check className="w-4 h-4" />
                      </Button>
                      <button
                        type="button"
                        className="p-2.5 text-gray hover:text-black transition-colors mb-0.5"
                        onClick={() => {
                          setAddingField(false);
                          setNewFieldLabel('');
                        }}
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="flex items-center gap-1.5 text-sm text-primary hover:text-primary/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      disabled={customFieldDefs.length >= 20}
                      onClick={() => setAddingField(true)}
                    >
                      <Plus className="w-4 h-4" />
                      Add custom field
                    </button>
                  )}
                </div>
              )}

              {(hasCounterpartyInfo || hasCustomFieldValues) && (
                <p className="text-xs text-gray-dark italic">
                  Counterparty info is encrypted and stored in your Data Vault. RIFT never sees it.
                </p>
              )}
            </div>
          </CollapsibleSection>

          {/* ── Submit ───────────────────────────────────────────────────── */}
          <div className="flex flex-col-reverse md:flex-row gap-3 pt-2">
            <Link href="/dashboard/requisites" className="md:flex-1">
              <Button type="button" variant="outline" className="w-full">
                Cancel
              </Button>
            </Link>
            <Button
              type="submit"
              variant="primary"
              className="md:flex-[2]"
              isLoading={isLoading}
              disabled={submitDisabled}
            >
              Create requisite
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Numbered section card used for every step of the form. */
function SectionCard({
  number,
  title,
  subtitle,
  children,
}: {
  number: number;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <Card variant="elevated">
      <CardContent className="p-6">
        <div className="flex items-start gap-3 mb-5">
          <div className="w-7 h-7 rounded-full bg-primary/10 text-primary flex items-center justify-center text-sm font-semibold shrink-0">
            {number}
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-base font-semibold text-black leading-tight">{title}</h2>
            {subtitle && <p className="text-xs text-gray mt-1 leading-snug">{subtitle}</p>}
          </div>
        </div>
        {children}
      </CardContent>
    </Card>
  );
}

/** Big tappable mode card for the asset-picker-mode radio. */
function ModeChoice({
  selected,
  icon,
  title,
  desc,
  onClick,
}: {
  selected: boolean;
  icon: React.ReactNode;
  title: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`text-left p-4 rounded-xl border transition-colors ${
        selected
          ? 'border-primary bg-primary/5'
          : 'border-gray-light bg-white hover:border-gray-dark/40'
      }`}
    >
      <div className="flex items-center gap-2 mb-1.5">
        <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${selected ? 'bg-primary/15 text-primary' : 'bg-gray-light text-gray-dark'}`}>
          {icon}
        </div>
        <p className="text-sm font-semibold text-black">{title}</p>
        {selected && <span className="ml-auto text-xs text-primary font-medium">Selected</span>}
      </div>
      <p className="text-xs text-gray leading-snug">{desc}</p>
    </button>
  );
}

/** Collapsible section card used for optional counterparty info. */
function CollapsibleSection({
  number,
  title,
  subtitle,
  open,
  onToggle,
  badge,
  children,
}: {
  number: number;
  title: string;
  subtitle?: string;
  open: boolean;
  onToggle: () => void;
  badge?: string | null;
  children: React.ReactNode;
}) {
  return (
    <Card variant="elevated">
      <button
        type="button"
        onClick={onToggle}
        className="w-full text-left p-6 flex items-start gap-3 hover:bg-gray-50 rounded-t-2xl transition-colors"
      >
        <div className="w-7 h-7 rounded-full bg-primary/10 text-primary flex items-center justify-center text-sm font-semibold shrink-0">
          {number}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-semibold text-black leading-tight">{title}</h2>
            {badge && (
              <span className="text-xs px-2 py-0.5 rounded-full bg-green-50 text-green-700 border border-green-200">
                {badge}
              </span>
            )}
          </div>
          {subtitle && <p className="text-xs text-gray mt-1 leading-snug">{subtitle}</p>}
        </div>
        <div className="text-gray-dark mt-0.5 shrink-0">
          {open ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
        </div>
      </button>
      {open && (
        <CardContent className="px-6 pb-6 pt-0">
          {children}
        </CardContent>
      )}
    </Card>
  );
}
