/**
 * Bank Accounts — fiat IBAN allowlist for the WhiteBIT provider.
 *
 * Rendered inside the WhiteBIT ProviderCard's read-only view (only when the
 * merchant has API credentials saved). Lets the merchant:
 *   - Add a new IBAN (cosign-gated → enclave allowlist)
 *   - Edit destination fields (cosign-gated, atomic id-preserving replace)
 *   - Remove an IBAN (cosign-gated; UX presents as lower-friction remove)
 *   - Toggle "auto bank transfer" per provider (cosign-gated)
 *
 * Pillar 7 boundary: this component never sees the full IBAN of a saved
 * beneficiary — the enclave returns last-4 only via list_fiat_beneficiaries.
 * Edits require the merchant to type the new IBAN; the form is not pre-
 * filled with the old IBAN even when editing.
 *
 * The "auto bank transfer" toggle here mirrors the agent-side cascade
 * check: enabling requires provider's auto-conversion to also be on. The
 * checkbox is disabled (greyed) when conversion is off, with a tooltip
 * explaining why.
 */
import { useState, useEffect, useRef, type FormEvent } from 'react';
import { Trash2, Pencil, Star } from 'lucide-react';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { Alert } from './ui/Alert';
import { ReauthDialog } from './ReauthDialog';
import * as api from '../api/client';
import { getOrCreateDeviceKeys, signRemoveBeneficiaryChallenge } from '../lib/device-keys';

interface BankAccountsProps {
  providerId: 'whitebit' | 'coinmania';
  /** Auto-conversion state for this provider — gates the bank-transfer toggle. */
  conversionEnabled: boolean;
  needs2fa: boolean;
  onNavigateToSecurity?: () => void;
}

/**
 * Rail metadata for UI display. Mirrors `enclave/src/config.rs SUPPORTED_RAILS`.
 *
 * Currency is shown as the primary label since that's what the merchant
 * cares about when picking ("which currency invoice does this IBAN
 * receive?"). Rail name (Hash Bank vs Pay-Unicard) shown as subtitle.
 */
interface RailInfo {
  rail: string;
  /** Exchange provider this rail settles through — filters the rail options. */
  provider: 'whitebit' | 'coinmania';
  currency: string;
  correspondent: string;
  minAmount: number;
  maxAmount: number;
  feeNote: string;
  tinRequired: boolean;
  /// Allowed bank codes at IBAN positions 5-6 (GExx**BG**... = Bank of
  /// Georgia). Mirrors the enclave's RailMeta.allowed_bank_codes —
  /// transfers to other banks (TBC proven 2026-06-11) are accepted by
  /// WhiteBIT then canceled in provider processing.
  allowedBankCodes: string[];
}
// Only rails with a live, SETTLED withdrawal are listed (2026-06-10/11
// verification against whitebit.ge). Must mirror the enclave's
// SUPPORTED_RAILS — the enclave rejects beneficiaries on unknown rails.
const RAILS: RailInfo[] = [
  { rail: 'WBGEL_PAYUNICARD_BANK_TRANSFER', provider: 'whitebit', currency: 'GEL', correspondent: 'Bank Transfer', minAmount: 20, maxAmount: 100_000, feeNote: 'Free', tinRequired: false, allowedBankCodes: ['BG'] },
  { rail: 'GEUSD_PAYUNICARD_BANK_TRANSFER', provider: 'whitebit', currency: 'USD', correspondent: 'Bank Transfer', minAmount: 10, maxAmount: 40_000, feeNote: 'Free', tinRequired: false, allowedBankCodes: ['BG'] },
  // Coinmania GEL — flat 1.0 GEL fee; needs receiver name (enclave builds
  // receiverName from first+last). BoG-only until a live settlement proves
  // otherwise (pending). Mirrors enclave SUPPORTED_RAILS.
  { rail: 'COINMANIA_NGEL_BANK_TRANSFER', provider: 'coinmania', currency: 'GEL', correspondent: 'Bank Transfer', minAmount: 10, maxAmount: 100_000, feeNote: '1 GEL', tinRequired: false, allowedBankCodes: ['BG'] },
];

/** Rails offered for a given exchange provider. */
function railsForProvider(providerId: string): RailInfo[] {
  return RAILS.filter((r) => r.provider === providerId);
}

const BANK_CODE_NAMES: Record<string, string> = {
  BG: 'Bank of Georgia',
  TB: 'TBC Bank',
  LB: 'Liberty Bank',
};

function railInfo(rail: string): RailInfo | undefined {
  return RAILS.find((r) => r.rail === rail);
}

interface FormState {
  rail: string;
  iban: string;
  beneficiary_first: string;
  beneficiary_last: string;
  tin: string;
  nickname: string;
  daily_cap: string;
  per_tx_cap: string;
}

const EMPTY_FORM: FormState = {
  rail: 'WBGEL_PAYUNICARD_BANK_TRANSFER',
  iban: '',
  beneficiary_first: '',
  beneficiary_last: '',
  tin: '',
  nickname: '',
  daily_cap: '',
  per_tx_cap: '',
};

export function BankAccounts({ providerId, conversionEnabled, needs2fa, onNavigateToSecurity }: BankAccountsProps) {
  const [beneficiaries, setBeneficiaries] = useState<api.FiatBeneficiarySummary[]>([]);
  const [bankTransferEnabled, setBankTransferEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [showAddModal, setShowAddModal] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Open the TOTP-prompt modal for direct removal. Two-step flow:
  // (1) trash icon click → confirmDeleteId, (2) confirm-trash click →
  // removeTotpId. The TOTP modal is the third + final step.
  const [removeTotpId, setRemoveTotpId] = useState<string | null>(null);
  const [removeTotpCode, setRemoveTotpCode] = useState('');
  const [removeTotpSubmitting, setRemoveTotpSubmitting] = useState(false);
  // Local error slot for the TOTP modal — the parent panel's Alert
  // is hidden behind the modal backdrop, so user-visible errors
  // during removal must surface here.
  const [removeTotpError, setRemoveTotpError] = useState('');
  const [toggleLoading, setToggleLoading] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => { mountedRef.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function load() {
    setLoading(true);
    try {
      const res = await api.listBeneficiaries();
      if (!mountedRef.current) return;
      setBeneficiaries(res.beneficiaries ?? []);
      setBankTransferEnabled(!!res.bankTransferEnabled?.[providerId]);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(e instanceof Error ? e.message : 'Failed to load bank accounts.');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  function handleApiError(err: unknown, fallback: string, retry: () => Promise<void>) {
    if (err instanceof api.ApiError) {
      const data = err.data as { code?: string } | undefined;
      if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
        setPendingAction(() => retry);
        setShowReauth(true);
        return;
      }
      if (data?.code === 'COSIGN_APPROVAL_CREATED') {
        setSuccess(
          `Approval requested. ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`,
        );
        // Refresh in case the apply already happened in another tab.
        void load();
        return;
      }
      setError(err.message);
    } else {
      setError(fallback);
    }
  }

  async function handleToggleBank(checked: boolean) {
    setError(''); setSuccess('');
    if (checked && !conversionEnabled) {
      setError('Enable auto-conversion first — bank transfers run after conversion completes.');
      return;
    }
    setToggleLoading(true);
    const doToggle = async () => {
      try {
        const res = await api.setBankTransferEnabled(providerId, checked);
        if (!mountedRef.current) return;
        if (res.code === 'COSIGN_APPROVAL_CREATED') {
          setSuccess(
            `Approval requested for ${checked ? 'enabling' : 'disabling'} auto bank transfer. ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`,
          );
          return;
        }
        setBankTransferEnabled(checked);
        setSuccess(`Auto bank transfer ${checked ? 'enabled' : 'disabled'}.`);
      } catch (err) {
        if (!mountedRef.current) return;
        handleApiError(err, 'Failed to update toggle.', doToggle);
      } finally {
        if (mountedRef.current) setToggleLoading(false);
      }
    };
    await doToggle();
  }

  async function handleSetDefault(id: string) {
    setError(''); setSuccess('');
    try {
      const res = await api.setBeneficiaryDefault(id);
      if (!res.success) {
        setError('Failed to set default.');
        return;
      }
      // Reload so the star moves to the right row.
      await load();
      setSuccess(res.alreadyDefault ? '' : 'Default updated.');
    } catch (err) {
      // 409 is the partial-unique-index race (two tabs setting default
      // for the same currency simultaneously). Refresh the list — the
      // other tab won, our merchant already has a different default.
      if (err instanceof api.ApiError && err.status === 409) {
        await load();
        setError('Another default change is in progress for this currency. The list has been refreshed.');
        return;
      }
      handleApiError(err, 'Failed to set default.', () => handleSetDefault(id));
    }
  }

  /**
   * Direct beneficiary removal (no cosign — per the auto-IBAN plan,
   * removal is fail-safe). Caller must supply a fresh TOTP code; the
   * device sig is generated client-side from the trusted-device key.
   * Those two factors are verified inside the enclave — no extra
   * agent-layer reauth (2026-06-12 relaxation).
   */
  async function handleDelete(id: string, totpCode: string) {
    setRemoveTotpError('');
    setError(''); setSuccess('');
    const doDelete = async () => {
      // Guard the modal during reauth retry — without this, the
      // pendingAction replay would skip the submitting flag flip and
      // the modal becomes click-closeable mid-retry (and the Remove
      // button re-enables, allowing a double-submit).
      setRemoveTotpSubmitting(true);
      try {
        const devicePubkey = await getOrCreateDeviceKeys();
        const challenge = await api.getDeviceChallenge(devicePubkey, 'remove_beneficiary');
        const sig = await signRemoveBeneficiaryChallenge(
          devicePubkey,
          challenge.nonce,
          challenge.expiresAt,
          id,
        );
        const res = await api.removeBeneficiary(id, {
          totpCode,
          devicePubkey,
          deviceNonce: challenge.nonce,
          deviceExpiresAt: challenge.expiresAt,
          deviceSignature: sig,
        });
        if (!mountedRef.current) return;
        if (!res.success) {
          setRemoveTotpError('Removal failed.');
          return;
        }
        setRemoveTotpId(null);
        setRemoveTotpCode('');
        setConfirmDeleteId(null);
        await load();
        setSuccess('Bank account removed.');
      } catch (err) {
        if (!mountedRef.current) return;
        // Surface errors INSIDE the TOTP modal — the parent panel's
        // Alert is hidden behind the modal backdrop.
        const msg = err instanceof api.ApiError ? err.message : 'Failed to remove bank account.';
        setRemoveTotpError(msg);
        handleApiError(err, 'Failed to remove bank account.', doDelete);
      } finally {
        if (mountedRef.current) setRemoveTotpSubmitting(false);
      }
    };
    await doDelete();
  }

  function openEdit(id: string) {
    setEditId(id);
  }

  function findBeneficiary(id: string): api.FiatBeneficiarySummary | undefined {
    return beneficiaries.find((b) => b.id === id);
  }

  return (
    <div className="mt-3 pt-3 border-t border-gray-100">
      <ReauthDialog
        open={showReauth}
        onClose={() => setShowReauth(false)}
        onSuccess={() => { setShowReauth(false); if (pendingAction) { pendingAction(); setPendingAction(null); } }}
        needs2fa={needs2fa}
      />
      {error && <Alert type="error" className="mb-3">{error}</Alert>}
      {success && <Alert type="success" className="mb-3">{success}</Alert>}

      <div className="flex items-center justify-between mb-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-dark">Bank Accounts</h3>
          <p className="text-xs text-gray mt-0.5">Allowlist of IBANs that can receive converted fiat.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => setShowAddModal(true)}>
          + Add IBAN
        </Button>
      </div>

      {loading ? (
        <p className="text-xs text-gray py-3">Loading…</p>
      ) : beneficiaries.length === 0 ? (
        <p className="text-xs text-gray py-3">
          No bank accounts registered. Add one to enable post-conversion withdrawals.
        </p>
      ) : (
        // Group by currency so the per-currency default semantics is
        // visually obvious — rails on the same currency share one
        // default, and without grouping the user sees unrelated rows
        // and wonders why setting one un-stars the other. Group order:
        // GEL → USD → EUR (typical priority in Georgia). Unknown rails
        // (e.g. removed legacy ones) fall through to "Other" at the end.
        <div className="space-y-3 mb-3">
          {(['GEL', 'USD', 'EUR', 'Other'] as const).flatMap((groupCurrency) => {
            const inGroup = beneficiaries.filter((b) => {
              const c = railInfo(b.rail)?.currency;
              return groupCurrency === 'Other' ? !c : c === groupCurrency;
            });
            if (inGroup.length === 0) return [];
            return [(
              <div key={groupCurrency}>
                <div className="flex items-baseline justify-between mb-1.5 px-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                    {groupCurrency}{inGroup.length > 1 ? ` · ${inGroup.length} accounts` : ''}
                  </span>
                  {inGroup.length > 1 && (
                    <span className="text-[10px] text-gray-400">
                      {groupCurrency} invoices auto-pre-select the starred account
                    </span>
                  )}
                </div>
                <ul className="space-y-2">
                  {inGroup.map((b) => {
                    const info = railInfo(b.rail);
                    const isConfirmingDelete = confirmDeleteId === b.id;
                    return (
                      <li key={b.id} className="flex items-center justify-between p-3 rounded-lg bg-gray-50 border border-gray-100">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-baseline gap-2">
                            <span className="text-sm font-medium text-gray-dark truncate">
                              {b.nickname || `(unnamed)`}
                            </span>
                            {info && (
                              <span className="text-[11px] uppercase tracking-wide text-gray-500">
                                {info.correspondent}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-gray font-mono mt-0.5">
                            IBAN ending in <span className="text-gray-dark">{b.iban_last4}</span>
                          </div>
                          {b.beneficiary_first && b.beneficiary_last && (
                            <div className="text-[11px] text-gray mt-0.5">
                              {b.beneficiary_first} {b.beneficiary_last}
                              {b.tin && <span className="ml-2">• TIN ending {b.tin.slice(-4)}</span>}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 ml-3">
                          <button
                            onClick={() => handleSetDefault(b.id)}
                            disabled={!!b.is_default_for_rail}
                            className={`p-1.5 rounded transition-colors ${
                              b.is_default_for_rail
                                ? 'text-amber-500 cursor-default'
                                : 'text-gray hover:text-amber-500 hover:bg-amber-50'
                            }`}
                            title={
                              b.is_default_for_rail
                                ? `Default for ${info?.currency ?? 'this currency'} invoices`
                                : `Make default for ${info?.currency ?? 'this currency'} invoices (auto-pre-selects on invoice creation; clears any existing ${info?.currency ?? ''} default)`
                            }
                          >
                            <Star
                              className="h-3.5 w-3.5"
                              fill={b.is_default_for_rail ? 'currentColor' : 'none'}
                            />
                          </button>
                          <button
                            onClick={() => openEdit(b.id)}
                            className="p-1.5 text-gray hover:text-gray-dark hover:bg-gray-100 rounded transition-colors"
                            title="Edit destination (cosign-gated)"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => {
                              if (isConfirmingDelete) {
                                // Confirmed click → open TOTP modal.
                                // Clear stale parent-panel banners + the
                                // modal's local error from any prior attempt.
                                setError('');
                                setSuccess('');
                                setRemoveTotpError('');
                                setRemoveTotpId(b.id);
                                setRemoveTotpCode('');
                              } else {
                                setConfirmDeleteId(b.id);
                              }
                            }}
                            className={`p-1.5 rounded transition-colors ${
                              isConfirmingDelete
                                ? 'bg-red-100 text-red-700 hover:bg-red-200'
                                : 'text-gray hover:text-red-700 hover:bg-red-50'
                            }`}
                            title={isConfirmingDelete ? 'Click again to confirm — TOTP required next' : 'Remove (TOTP + trusted device)'}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )];
          })}
        </div>
      )}

      <label
        className={`flex items-start gap-2 text-sm text-gray-dark cursor-pointer pt-2 ${conversionEnabled ? '' : 'opacity-50 cursor-not-allowed'}`}
        title={!conversionEnabled ? 'Enable auto-conversion first.' : ''}
      >
        <input
          type="checkbox"
          // Show effective state: bank transfer is functionally off whenever
          // conversion is off (the enclave's H2 interlock refuses the withdraw
          // regardless of the sealed bank_transfer flag). Visualising it as
          // unchecked when conversion is off keeps the UI honest about what
          // will actually happen. The underlying sealed state is preserved —
          // when conversion is re-enabled, bank transfer comes back on if it
          // was previously enabled.
          checked={conversionEnabled && bankTransferEnabled}
          disabled={!conversionEnabled || toggleLoading}
          onChange={(e) => handleToggleBank(e.target.checked)}
          className="mt-0.5 rounded border-gray-300"
        />
        <div className="flex-1">
          <div>
            Auto bank transfer after conversion
            {toggleLoading && <span className="ml-2 text-xs text-gray">(saving...)</span>}
          </div>
          <div className="text-[11px] text-gray mt-0.5">
            {conversionEnabled
              ? 'When on, converted fiat is withdrawn to the IBAN selected at invoice creation.'
              : bankTransferEnabled
                ? 'Auto-conversion is off — bank transfers paused. Will resume if you re-enable auto-conversion.'
                : 'Auto-conversion must be on. Bank transfers run after conversion completes.'}
          </div>
        </div>
      </label>

      {/* TOTP-prompt modal for direct (no-cosign) beneficiary removal */}
      {removeTotpId && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => { if (!removeTotpSubmitting) { setRemoveTotpId(null); setRemoveTotpCode(''); } }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl max-w-sm w-full p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-gray-dark mb-1">Confirm bank account removal</h3>
            <p className="text-xs text-gray mb-4">
              Enter your 6-digit authenticator code to remove this bank account.
              Removal is immediate — no separate approval is required.
            </p>
            {removeTotpError && (
              <Alert type="error" className="mb-3">{removeTotpError}</Alert>
            )}
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (removeTotpSubmitting) return;
                if (!/^\d{6}$/.test(removeTotpCode.trim())) {
                  setRemoveTotpError('TOTP code must be 6 digits.');
                  return;
                }
                setRemoveTotpError('');
                // handleDelete owns the submitting flag from here so
                // the reauth-retry path keeps the modal locked too.
                await handleDelete(removeTotpId, removeTotpCode.trim());
              }}
            >
              <Input
                label="TOTP code"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={removeTotpCode}
                onChange={(e) => setRemoveTotpCode(e.target.value.replace(/\D/g, ''))}
                placeholder="6-digit code"
                autoFocus
                required
              />
              <div className="flex gap-2 mt-4">
                <Button
                  type="button"
                  variant="outline"
                  className="flex-1"
                  onClick={() => { setRemoveTotpId(null); setRemoveTotpCode(''); }}
                  disabled={removeTotpSubmitting}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="primary" className="flex-1" isLoading={removeTotpSubmitting}>
                  Remove
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showAddModal && (
        <BeneficiaryModal
          mode="add"
          providerId={providerId}
          initialId={null}
          initialBeneficiary={null}
          onClose={() => setShowAddModal(false)}
          onSuccess={() => { setShowAddModal(false); void load(); }}
          onPendingApproval={() => {
            setShowAddModal(false);
            setSuccess(`Approval requested. ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`);
          }}
          needs2fa={needs2fa}
        />
      )}

      {editId && (() => {
        const b = findBeneficiary(editId);
        if (!b) return null;
        return (
          <BeneficiaryModal
            mode="edit"
            providerId={providerId}
            initialId={b.id}
            initialBeneficiary={b}
            onClose={() => setEditId(null)}
            onSuccess={() => { setEditId(null); void load(); }}
            onPendingApproval={() => {
              setEditId(null);
              setSuccess(`Approval requested. ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`);
            }}
            needs2fa={needs2fa}
          />
        );
      })()}
    </div>
  );
}

// ─── Add / Edit modal ───────────────────────────────────────────────────────

interface BeneficiaryModalProps {
  mode: 'add' | 'edit';
  providerId: 'whitebit' | 'coinmania';
  initialId: string | null;
  initialBeneficiary: api.FiatBeneficiarySummary | null;
  onClose: () => void;
  onSuccess: () => void;
  onPendingApproval: () => void;
  needs2fa: boolean;
}

function BeneficiaryModal({
  mode,
  providerId,
  initialId,
  initialBeneficiary,
  onClose,
  onSuccess,
  onPendingApproval,
  needs2fa,
}: BeneficiaryModalProps) {
  const providerRails = railsForProvider(providerId);
  const [form, setForm] = useState<FormState>(() => {
    if (initialBeneficiary) {
      return {
        rail: initialBeneficiary.rail,
        // IBAN is intentionally NOT pre-filled on edit — the enclave only
        // returns last-4. Merchant has to retype if they want to keep it
        // OR a different IBAN to change it.
        iban: '',
        beneficiary_first: initialBeneficiary.beneficiary_first ?? '',
        beneficiary_last: initialBeneficiary.beneficiary_last ?? '',
        tin: initialBeneficiary.tin ?? '',
        nickname: initialBeneficiary.nickname ?? '',
        daily_cap: initialBeneficiary.daily_cap ?? '',
        per_tx_cap: initialBeneficiary.per_tx_cap ?? '',
      };
    }
    // Add mode: default to the first rail for THIS provider (WBGEL for
    // whitebit, COINMANIA_NGEL for coinmania) rather than the module default.
    return { ...EMPTY_FORM, rail: railsForProvider(providerId)[0]?.rail ?? EMPTY_FORM.rail };
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [showReauth, setShowReauth] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const railMeta = railInfo(form.rail);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return; // belt-and-suspenders against rapid double-submit
    setError('');
    // Flip submitting BEFORE preflight so a rapid second Enter press during
    // even sub-millisecond preflight is rejected. Reset on validation
    // failure so the user can correct and resubmit.
    setSubmitting(true);

    // Client-side preflight — enclave revalidates regardless. Cheap rejections
    // here so the merchant doesn't waste a cosign approval on bad input.
    const ibanTrim = form.iban.trim().toUpperCase();
    const failPreflight = (msg: string) => {
      setError(msg);
      setSubmitting(false);
    };
    if (!ibanTrim) {
      failPreflight('IBAN is required.');
      return;
    }
    if (ibanTrim.length < 15 || ibanTrim.length > 34) {
      failPreflight('IBAN length must be 15-34 characters (ISO 13616).');
      return;
    }
    if (!/^[A-Z0-9]+$/.test(ibanTrim)) {
      failPreflight('IBAN must be alphanumeric ASCII (no spaces or punctuation).');
      return;
    }
    if (!/^[A-Z]{2}/.test(ibanTrim)) {
      failPreflight('IBAN must start with a 2-letter country code.');
      return;
    }
    if (railMeta && railMeta.allowedBankCodes.length > 0) {
      if (!ibanTrim.startsWith('GE') || ibanTrim.length < 6) {
        failPreflight('This rail only supports Georgian IBANs (GE...).');
        return;
      }
      const bankCode = ibanTrim.slice(4, 6);
      if (!railMeta.allowedBankCodes.includes(bankCode)) {
        const bankName = BANK_CODE_NAMES[bankCode] ?? `bank code ${bankCode}`;
        failPreflight(
          `Only Bank of Georgia IBANs (GExxBG...) are supported — transfers to ${bankName} are canceled by the payment provider and never arrive.`,
        );
        return;
      }
    }
    if (railMeta?.tinRequired) {
      if (!form.beneficiary_first.trim() || !form.beneficiary_last.trim()) {
        failPreflight('First and last name are required for this rail.');
        return;
      }
      if (!/^\d{10}$/.test(form.tin.trim())) {
        failPreflight('TIN must be exactly 10 digits (Georgian TIN spec).');
        return;
      }
    }
    // Coinmania builds the REQUIRED `receiverName` from first + last (the
    // enclave refuses to sign a withdrawal with an empty receiver name), so
    // require them at add-time rather than failing late at payout (audit).
    if (railMeta?.provider === 'coinmania') {
      if (!form.beneficiary_first.trim() || !form.beneficiary_last.trim()) {
        failPreflight('First and last name are required for Coinmania payouts — they are used as the bank receiver name.');
        return;
      }
    }

    const body: api.AddBeneficiaryRequest = {
      rail: form.rail,
      iban: ibanTrim,
      beneficiary_first: form.beneficiary_first.trim() || undefined,
      beneficiary_last: form.beneficiary_last.trim() || undefined,
      tin: form.tin.trim() || undefined,
      nickname: form.nickname.trim() || undefined,
      daily_cap: form.daily_cap.trim() || undefined,
      per_tx_cap: form.per_tx_cap.trim() || undefined,
    };
    if (mode === 'add' && initialId) body.id = initialId;

    const doSubmit = async () => {
      try {
        const res = mode === 'add'
          ? await api.addBeneficiary(body)
          : await api.editBeneficiary(initialId!, body);
        if (!mountedRef.current) return;
        if (res.code === 'COSIGN_APPROVAL_CREATED') {
          onPendingApproval();
          return;
        }
        onSuccess();
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof api.ApiError) {
          const data = err.data as { code?: string } | undefined;
          if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
            setShowReauth(true);
            return;
          }
          if (data?.code === 'COSIGN_APPROVAL_CREATED') {
            onPendingApproval();
            return;
          }
          setError(err.message);
        } else {
          setError(mode === 'add' ? 'Failed to add bank account.' : 'Failed to update bank account.');
        }
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };
    await doSubmit();
  }

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 overflow-y-auto"
      onClick={() => {
        // Don't close while a request is in flight (avoids losing the
        // result silently) OR while the reauth child dialog is open
        // (its clicks bubble up here — closing this modal would unmount
        // the reauth dialog mid-typing).
        if (submitting || showReauth) return;
        onClose();
      }}
    >
      <ReauthDialog
        open={showReauth}
        onClose={() => setShowReauth(false)}
        onSuccess={() => { setShowReauth(false); void handleSubmit(new Event('submit') as unknown as FormEvent); }}
        needs2fa={needs2fa}
      />
      <div
        className="bg-white rounded-2xl shadow-xl max-w-md w-full my-8 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between px-5 pt-5 pb-3 border-b border-gray-200">
          <div>
            <h2 className="text-base font-semibold text-gray-dark">
              {mode === 'add' ? 'Add Bank Account' : 'Edit Bank Account'}
            </h2>
            <p className="text-[11px] text-gray mt-1">
              {mode === 'edit'
                ? 'Changing destination fields requires merchant approval (co-sign + 2FA).'
                : 'Adding requires merchant approval (co-sign + 2FA).'}
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-3">
          {error && <Alert type="error">{error}</Alert>}

          <div>
            <label className="block text-xs font-medium text-gray-dark mb-1">Rail (currency • correspondent)</label>
            <select
              value={form.rail}
              onChange={(e) => setForm({ ...form, rail: e.target.value })}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary"
            >
              {providerRails.map((r) => (
                <option key={r.rail} value={r.rail}>
                  {r.currency} • {r.correspondent}
                </option>
              ))}
            </select>
            {railMeta && (
              <div className="text-[11px] text-gray mt-1.5 leading-relaxed">
                Min {railMeta.minAmount} • Max {railMeta.maxAmount.toLocaleString()} • Fee: {railMeta.feeNote}
                {railMeta.allowedBankCodes.length > 0 &&
                  ` • ${railMeta.allowedBankCodes.map((c) => BANK_CODE_NAMES[c] ?? c).join('/')} IBANs only`}
                {railMeta.tinRequired && ' • Requires Georgian TIN'}
              </div>
            )}
          </div>

          <Input
            label={mode === 'edit' ? 'IBAN (re-enter to confirm)' : 'IBAN'}
            value={form.iban}
            onChange={(e) => setForm({ ...form, iban: e.target.value })}
            placeholder="GE00BG0000000000000000"
            required
          />

          <Input
            label="Nickname (for your reference)"
            value={form.nickname}
            onChange={(e) => setForm({ ...form, nickname: e.target.value })}
            placeholder="My TBC GEL"
            maxLength={64}
          />

          {/* Account-holder name: optional on the live rails (WhiteBIT
              accepts the withdrawal without it) but recommended — banks
              may bounce transfers whose beneficiary name doesn't match
              the account holder. */}
          <div className="grid grid-cols-2 gap-2">
            <Input
              label="First name (recommended)"
              value={form.beneficiary_first}
              onChange={(e) => setForm({ ...form, beneficiary_first: e.target.value })}
              required={!!railMeta?.tinRequired}
            />
            <Input
              label="Last name (recommended)"
              value={form.beneficiary_last}
              onChange={(e) => setForm({ ...form, beneficiary_last: e.target.value })}
              required={!!railMeta?.tinRequired}
            />
          </div>
          {railMeta?.tinRequired && (
            <Input
              label="Georgian TIN (10 digits)"
              value={form.tin}
              onChange={(e) => setForm({ ...form, tin: e.target.value.replace(/\D/g, '').slice(0, 10) })}
              placeholder="0123456789"
              maxLength={10}
              required
            />
          )}

          <details className="text-xs text-gray-dark">
            <summary className="cursor-pointer text-gray hover:text-gray-dark">Advanced — per-beneficiary caps (optional)</summary>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <Input
                label="Per-tx cap"
                value={form.per_tx_cap}
                onChange={(e) => setForm({ ...form, per_tx_cap: e.target.value })}
                placeholder={`≤ ${railMeta?.maxAmount.toLocaleString() ?? ''}`}
              />
              <Input
                label="Daily cap"
                value={form.daily_cap}
                onChange={(e) => setForm({ ...form, daily_cap: e.target.value })}
                placeholder={`≤ ${railMeta?.maxAmount.toLocaleString() ?? ''}`}
              />
            </div>
          </details>

          <div className="flex justify-end gap-2 pt-2 border-t border-gray-200">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" size="sm" isLoading={submitting}>
              {mode === 'add' ? 'Request Approval' : 'Request Approval'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
