/**
 * Renders the raw Identomat /result/ payload that we stored on the merchant
 * row. The exact shape isn't fully documented and may evolve, so we display
 * what we know (decision, similarity, document type, reject reason, person
 * fields) and surface the rest as a collapsed JSON dump for forensic review.
 *
 * Lives in its own file so the parent admin page stays manageable. Pure
 * presentation — no client hooks.
 */

interface IdentityMismatchShape {
  field: string;
  typed: string;
  extracted: string;
  severity: 'strict' | 'soft';
}

interface IdentomatReportShape {
  result?: string;
  live?: boolean;
  similarity?: number;
  document_type?: string;
  name?: string; // KYB-only: extracted company name
  reject_reason?: { value?: string; description?: string };
  person?: Record<string, unknown>;
  childSessions?: { id: string; name?: string; status?: string }[];
  questionnaires?: unknown[];
  // Added by rift-side check (`compareIdentity`) — array of fields
  // where the merchant-typed onboarding value disagreed with the
  // value Identomat extracted from the ID document.
  _rift_identity_mismatches?: IdentityMismatchShape[];
  // KYB-only: the full child session payload (legal rep's KYC) fetched
  // by the server during /check-result. Parent KYB has `person: {}`
  // empty, so without this the admin would see no extracted-person
  // data at all. Same shape as a KYC-style top-level result.
  _rift_child_session?: IdentomatReportShape;
  [key: string]: unknown;
}

/**
 * Combine parent + child decisions the same way the server's
 * combineIdentomatStatus does. Duplicated here because this is a
 * client/render-only file (no server imports). Update both together.
 *
 * Rule: any REJECTED → REJECTED; any MANUAL_CHECK → MANUAL_CHECK;
 * both APPROVED → APPROVED; else IN_PROGRESS.
 */
function combinePanelDecision(parentResult: string | undefined, childResult: string | undefined): string {
  const p = String(parentResult ?? '').toUpperCase();
  const c = String(childResult ?? '').toUpperCase();
  if (p === 'REJECTED' || c === 'REJECTED') return 'REJECTED';
  if (p === 'MANUAL_CHECK' || c === 'MANUAL_CHECK') return 'MANUAL_CHECK';
  const stillProcessing = (code: string) => code === 'IN_PROGRESS' || code === '';
  if (childResult === undefined || childResult === null) {
    if (p === 'APPROVED') return 'APPROVED';
    if (stillProcessing(p)) return 'IN_PROGRESS';
    return 'MANUAL_CHECK';
  }
  if (p === 'APPROVED' && c === 'APPROVED') return 'APPROVED';
  if (stillProcessing(p) || stillProcessing(c)) return 'IN_PROGRESS';
  return 'MANUAL_CHECK';
}

export function IdentomatReportPanel({ report }: { report: Record<string, unknown> }) {
  const r = report as IdentomatReportShape;
  // Use combined parent + child decision so KYB rows where parent
  // APPROVED but child REJECTED show as RED REJECTED, not green
  // APPROVED. The parent.result alone is misleading for KYB — admin
  // would see a green badge and assume nothing's wrong, then verify,
  // silently overriding a rejected legal-rep KYC.
  const parentResult = r.result ?? 'UNKNOWN';
  const childResult = r._rift_child_session?.result;
  const combinedDecision = combinePanelDecision(parentResult, childResult);
  // If Identomat APPROVED both AND RIFT's cross-check found mismatches,
  // the effective decision is "held for review" — admin must explicitly
  // verify. Downgrade the badge text + color when mismatches are present.
  const hasMismatches = Array.isArray(r._rift_identity_mismatches)
    && r._rift_identity_mismatches.length > 0;
  const hasStrict = hasMismatches
    && r._rift_identity_mismatches!.some((m) => m.severity === 'strict');
  const decisionLabel = combinedDecision === 'APPROVED' && hasMismatches
    ? (hasStrict ? 'HELD FOR REVIEW (strict mismatch)' : 'HELD FOR REVIEW (name mismatch)')
    : combinedDecision === 'REJECTED' && String(parentResult).toUpperCase() === 'APPROVED'
      ? 'REJECTED (legal rep KYC failed)'
      : combinedDecision;
  const decisionStyle =
    combinedDecision === 'APPROVED' && !hasMismatches ? 'bg-green-50 text-green-700 border-green-200'
    : combinedDecision === 'REJECTED' ? 'bg-red-50 text-red-700 border-red-200'
    : (combinedDecision === 'MANUAL_CHECK' || hasMismatches) ? 'bg-amber-50 text-amber-700 border-amber-200'
    : 'bg-gray-50 text-gray-700 border-gray-200';

  return (
    <div className="mt-4 border-t border-gray-light pt-4">
      <h3 className="text-xs font-semibold text-gray uppercase mb-3">
        Identomat Verification Report
      </h3>

      <div className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium mb-3 ${decisionStyle}`}>
        <span>Decision: {decisionLabel}</span>
        {r.similarity !== undefined && r.similarity > 0 && (
          <span className="text-xs opacity-75">· Match {(r.similarity * 100).toFixed(1)}%</span>
        )}
        {r.live !== undefined && (
          <span className="text-xs opacity-75">· Live: {r.live ? 'yes' : 'no'}</span>
        )}
      </div>

      {r.reject_reason && (
        <div className="mb-3 p-3 bg-red-50 border border-red-200 rounded-lg text-sm">
          <div className="font-medium text-red-900">
            {r.reject_reason.value ?? 'Rejected'}
          </div>
          {r.reject_reason.description && (
            <div className="text-red-800 mt-0.5">{r.reject_reason.description}</div>
          )}
        </div>
      )}

      {/* Identity mismatches: Identomat APPROVED but the data the
          merchant typed at /onboarding didn't line up with what was on
          the ID. Strict mismatches (personalNumber / idNumber / DOB) mean
          you almost certainly have the wrong person — DO NOT verify.
          Soft mismatches (firstName / lastName) usually mean
          transliteration (David vs DAVIT) — safe to verify if the
          strict fields all match. */}
      {Array.isArray(r._rift_identity_mismatches) && r._rift_identity_mismatches.length > 0 && (
        <div className="mb-3 p-3 bg-amber-50 border border-amber-300 rounded-lg text-sm">
          <div className="font-medium text-amber-900 mb-1.5">
            Identity mismatch — review before verifying
          </div>
          <div className="text-amber-800 text-xs mb-2">
            Merchant-typed values disagreed with what Identomat extracted from the ID.
            {r._rift_identity_mismatches.some((m) => m.severity === 'strict')
              ? ' Strict field mismatch — likely impersonation. Reject unless you can explain it.'
              : ' All mismatches are name-only (likely transliteration). Verify if you can confirm the same person.'}
          </div>
          <table className="w-full text-xs">
            <thead className="text-amber-700">
              <tr>
                <th className="text-left py-1 pr-2 font-medium">Field</th>
                <th className="text-left py-1 pr-2 font-medium">Merchant typed</th>
                <th className="text-left py-1 pr-2 font-medium">On ID document</th>
                <th className="text-left py-1 font-medium">Severity</th>
              </tr>
            </thead>
            <tbody>
              {r._rift_identity_mismatches.map((m, i) => (
                <tr key={i} className="border-t border-amber-200">
                  <td className="py-1 pr-2 font-mono text-amber-900">
                    {m.field === 'kybChildSession' ? 'KYB sub-session' : m.field}
                  </td>
                  <td className="py-1 pr-2 text-amber-900">{m.typed || '—'}</td>
                  <td className="py-1 pr-2 text-amber-900">{m.extracted || '—'}</td>
                  <td className="py-1">
                    <span className={
                      m.severity === 'strict'
                        ? 'inline-block px-1.5 py-0.5 rounded bg-red-100 text-red-800 font-medium'
                        : 'inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800'
                    }>
                      {m.severity}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {r.document_type && (
        <div className="text-sm mb-3">
          <span className="text-gray">Document type:</span>{' '}
          <span className="font-medium text-black">{r.document_type}</span>
        </div>
      )}

      {r.person && typeof r.person === 'object' && Object.keys(r.person).length > 0 && (
        <div className="mb-3">
          <h4 className="text-xs font-semibold text-gray uppercase mb-1.5">
            Extracted Person Data
          </h4>
          <div className="grid grid-cols-2 gap-2 text-sm">
            {Object.entries(r.person).map(([k, v]) => (
              <div key={k}>
                <span className="text-gray text-xs">{k}:</span>{' '}
                <span className="text-black">{formatValue(v)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* KYB-only: company name + legal rep's KYC child session.
          The parent KYB response has `person: {}` empty, so the section
          above shows nothing for BUSINESS merchants. The legal rep's
          full extracted person data lives in `_rift_child_session`,
          fetched by the server during /check-result. Without this
          rendering, the admin couldn't evaluate the mismatch table. */}
      {r.name && (
        <div className="text-sm mb-3">
          <span className="text-gray">Company name (extracted):</span>{' '}
          <span className="font-medium text-black">{r.name}</span>
        </div>
      )}
      {r._rift_child_session && (
        <div className="mb-3 p-3 bg-blue-50 border border-blue-200 rounded-lg">
          <h4 className="text-xs font-semibold text-blue-900 uppercase mb-2">
            Legal Representative — KYC sub-session
          </h4>
          <div className="flex items-center gap-2 text-xs mb-2">
            <span className={
              r._rift_child_session.result === 'approved' || r._rift_child_session.result === 'APPROVED'
                ? 'inline-block px-2 py-0.5 rounded bg-green-100 text-green-800 font-medium'
                : 'inline-block px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium'
            }>
              {String(r._rift_child_session.result ?? 'unknown').toUpperCase()}
            </span>
            {r._rift_child_session.similarity !== undefined && (
              <span className="text-blue-900">Match {(r._rift_child_session.similarity * 100).toFixed(1)}%</span>
            )}
            {r._rift_child_session.live !== undefined && (
              <span className="text-blue-900">· Live: {r._rift_child_session.live ? 'yes' : 'no'}</span>
            )}
            {r._rift_child_session.document_type && (
              <span className="text-blue-900">· Doc: {r._rift_child_session.document_type}</span>
            )}
          </div>
          {r._rift_child_session.person && typeof r._rift_child_session.person === 'object'
            && Object.keys(r._rift_child_session.person).length > 0 && (
            <div className="grid grid-cols-2 gap-2 text-sm">
              {Object.entries(r._rift_child_session.person).map(([k, v]) => (
                <div key={k}>
                  <span className="text-blue-700 text-xs">{k}:</span>{' '}
                  <span className="text-blue-950">{formatValue(v)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <details className="mt-3">
        <summary className="text-xs text-gray cursor-pointer hover:text-black">
          Raw response (full Identomat /result/ payload)
        </summary>
        <pre className="mt-2 p-3 bg-gray-50 text-xs text-gray-dark rounded-lg overflow-x-auto whitespace-pre-wrap break-words max-h-96">
          {JSON.stringify(report, null, 2)}
        </pre>
      </details>
    </div>
  );
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}
