// Call timing (docs/CLAIM_LEDGER.md section 1). Every call is sealed before its window opens.

/** Minimum lead between the decision and the start of the window. */
export const T0_MIN_LEAD_SECS = 180n;

/** t0 = the first minute boundary at or after `decisionTs + 180 s` (Unix seconds). */
export function chooseT0(decisionTs: bigint): bigint {
  const earliest = decisionTs + T0_MIN_LEAD_SECS;
  const rem = ((earliest % 60n) + 60n) % 60n;
  return rem === 0n ? earliest : earliest + (60n - rem);
}

/** The program's rule: a commit is valid only if its chain time is at or before t0. */
export function commitInTime(committedTs: bigint, t0: bigint): boolean {
  return committedTs <= t0;
}

/** Evidence freshness gate: every item fetched within the 120 s before the commit is sent. */
export const EVIDENCE_MAX_AGE_SECS = 120n;
export function evidenceFresh(fetchedAt: bigint, sendAt: bigint): boolean {
  return fetchedAt <= sendAt && sendAt - fetchedAt <= EVIDENCE_MAX_AGE_SECS;
}
