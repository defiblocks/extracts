/**
 * Wrong-network recovery task-id helpers.
 *
 * A recovery's enclave dedup key is the task id (= the cosign's refund_id). If a
 * recovery signs but the tx reverts, that key is burned — so a retry must use a
 * FRESH id. We encode the recovery round in the id: round 1 keeps the bare
 * `recover-{depositId}`; round N>1 appends `-r{N}`. Deposit ids are CUIDs (no
 * dashes), so stripping a trailing `-r{N}` recovers the deposit id unambiguously.
 */

/** Round-specific task id / cosign refund_id for a recovery. */
export function recoverTaskId(depositId: string, round: number): string {
  return round > 1 ? `recover-${depositId}-r${round}` : `recover-${depositId}`;
}

/** Extract the deposit id from a recover task id (with or without the `recover-`
 *  prefix, with or without a `-r{N}` round suffix). */
export function recoverDepositId(taskIdOrSuffix: string): string {
  const s = taskIdOrSuffix.startsWith('recover-')
    ? taskIdOrSuffix.slice('recover-'.length)
    : taskIdOrSuffix;
  return s.replace(/-r\d+$/, '');
}
