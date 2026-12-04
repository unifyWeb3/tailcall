// Pre-registered resolution rules (docs/CLAIM_LEDGER.md section 2). Rule ids are append-only:
// an id is never reused or renumbered, and a retired rule keeps its id. The 24h horizon was cut
// (ruling 2026-12-04), so it never received an id.

export const RULES = {
  LP_HOLD_1H: 1,
  NO_CRASH_1H: 2,
} as const;
export type RuleName = keyof typeof RULES;
export type RuleId = (typeof RULES)[RuleName];

export interface RuleSpec {
  readonly name: RuleName;
  readonly horizonSecs: number;
  /** The only threshold_param value a call under this rule may carry. */
  readonly thresholdParam: number;
  /** Unit of threshold_param for this rule. */
  readonly thresholdUnit: "usd_cents_max_gross_lp_removed" | "bps_of_reference_price";
}

export const RULE_SPECS: Readonly<Record<RuleId, RuleSpec>> = {
  1: { name: "LP_HOLD_1H", horizonSecs: 3600, thresholdParam: 500_000, thresholdUnit: "usd_cents_max_gross_lp_removed" },
  2: { name: "NO_CRASH_1H", horizonSecs: 3600, thresholdParam: 5_000, thresholdUnit: "bps_of_reference_price" },
};

export function isRuleId(n: number): n is RuleId {
  return Object.prototype.hasOwnProperty.call(RULE_SPECS, n);
}

/** Gate bits recorded in the sealed call. A sealed call has every bit set; the field records which gates ran. */
export const GATES = {
  freshness: 1 << 0,
  universe: 1 << 1,
  completeness: 1 << 2,
  coverage: 1 << 3,
  grounding: 1 << 4,
  skeptic: 1 << 5,
  creditHeadroom: 1 << 6,
  dedupe: 1 << 7,
  referenceCandle: 1 << 8,
  lpCoverageDex: 1 << 9,
} as const;
export const ALL_GATES_MASK = Object.values(GATES).reduce((a, b) => a | b, 0);
