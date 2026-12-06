// Per-call scoring and the two baselines (docs/CLAIM_LEDGER.md section 4). Integers only.
import { BRIER_SCALE, brierE8 } from "./brier.js";
import { P_BPS_MAX, P_BPS_MIN } from "./commitment.js";

export type UnresolvableCode = "GONE" | "API" | "INVALID" | "NO_DATA";

/** On-chain reason codes of `mark_unresolvable` (docs/HASHING.md section 10; programs/tailcall). */
export const UNRESOLVABLE_REASON_CODES: Readonly<Record<UnresolvableCode, number>> = { GONE: 1, API: 2, INVALID: 3, NO_DATA: 4 };

export type CallFinal =
  | { readonly kind: "resolved"; readonly pBps: number; readonly outcome: boolean }
  | { readonly kind: "unresolvable"; readonly code: UnresolvableCode }
  /** Committed but not revealed by horizon_ts + 6 h. */
  | { readonly kind: "never_revealed" };

/**
 * Brier score of one call in 1e8 units, or null when the call is excluded (unresolvable).
 * A call that was never revealed scores 1e8 (= 1.0, the worst case), even though a revealed
 * probability in [100, 9900] could score at most 9.801e7.
 */
export function scoreCallE8(c: CallFinal): bigint | null {
  switch (c.kind) {
    case "resolved":
      return brierE8(c.pBps, c.outcome);
    case "never_revealed":
      return BRIER_SCALE;
    case "unresolvable":
      return null;
  }
}

export const B0_BPS = 5000;

/**
 * B1: share of YES among the rule's calls resolved before this call's t0, in bps, clamped to
 * [100, 9900]; 5000 when there are none. Rounds half up. The caller passes only prior outcomes.
 */
export function b1Bps(priorYes: number, priorResolved: number): number {
  if (!Number.isInteger(priorYes) || !Number.isInteger(priorResolved) || priorYes < 0 || priorYes > priorResolved) {
    throw new RangeError("invalid prior counts");
  }
  if (priorResolved === 0) return B0_BPS;
  const bps = Math.floor((priorYes * 10_000 * 2 + priorResolved) / (priorResolved * 2));
  return Math.min(P_BPS_MAX, Math.max(P_BPS_MIN, bps));
}
