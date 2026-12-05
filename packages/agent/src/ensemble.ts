// Analyst ensemble (D57): ANALYST_RUNS parallel analyst runs on the same prompt. Only runs that
// pass the verifier count: the sealed p per rule is the median of the passing runs' p (the mean
// rounded to a whole bps when exactly two pass), and at least MIN_PASSING_RUNS must pass. The card
// narrative comes from the passing run closest to the sealed p. A failed run never touches p, the
// card or the skeptic; it only counts toward the first-pass grounding rate (C2). The spread of the
// passing runs is recorded on the card, in the shadow table and in ledger/; it is not a gate.
import type { AnalystOutput, RuleName } from "./llmSchemas.js";
import type { Verification } from "./verifier.js";

export const ANALYST_RUNS = 3;
export const MIN_PASSING_RUNS = 2;

export interface AnalystRun {
  readonly value: AnalystOutput;
  readonly verification: Verification;
}

export interface RuleEnsemble {
  readonly rule: RuleName;
  /** The sealed p: median of the passing runs' p_bps for this rule. */
  readonly pBps: number;
  /** The passing runs' p_bps for this rule, in run order. */
  readonly runs: readonly number[];
  /** max − min of `runs`. */
  readonly spreadBps: number;
}

export interface Combined {
  /** True when at least MIN_PASSING_RUNS passed and at least one rule has a sealed p. */
  readonly ok: boolean;
  readonly passing: number;
  readonly perRule: readonly RuleEnsemble[];
  /** Index into the runs of the passing run closest to the sealed p, or -1. */
  readonly chosen: number;
}

/** Median; an even count takes the mean of the middle two, rounded half up to a whole bps. */
export function medianBps(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error("median of nothing");
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : Math.round(((s[mid - 1] as number) + (s[mid] as number)) / 2);
}

const pOf = (run: AnalystRun, rule: RuleName): number | undefined => run.value.calls.find((c) => c.rule === rule)?.p_bps;

export function combineRuns(runs: readonly AnalystRun[], rules: readonly RuleName[]): Combined {
  const passingIdx = runs.flatMap((r, i) => (r.verification.grounded ? [i] : []));
  const none: Combined = { ok: false, passing: passingIdx.length, perRule: [], chosen: -1 };
  if (passingIdx.length < MIN_PASSING_RUNS) return none;
  const perRule: RuleEnsemble[] = [];
  for (const rule of rules) {
    const ps = passingIdx.map((i) => pOf(runs[i] as AnalystRun, rule)).filter((x): x is number => x !== undefined);
    if (ps.length >= MIN_PASSING_RUNS) perRule.push({ rule, pBps: medianBps(ps), runs: ps, spreadBps: Math.max(...ps) - Math.min(...ps) });
  }
  if (perRule.length === 0) return none;
  let chosen = -1;
  let best = Infinity;
  for (const i of passingIdx) {
    const run = runs[i] as AnalystRun;
    const dist = perRule.reduce((a, e) => a + Math.abs((pOf(run, e.rule) ?? 10_000) - e.pBps), 0);
    if (dist < best) {
      best = dist;
      chosen = i;
    }
  }
  return { ok: true, passing: passingIdx.length, perRule, chosen };
}
