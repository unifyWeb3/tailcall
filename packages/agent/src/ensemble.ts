// Analyst ensemble (D57, D60): ENSEMBLE_RUNS parallel analyst runs on the same prompt (default 1).
// Only runs that pass the verifier count: the sealed p per rule is the median of the passing runs'
// p (the mean rounded to a whole bps when exactly two pass), and a majority must pass
// (minPassingRuns: 1 of 1, 2 of 3). The card
// narrative comes from the passing run closest to the sealed p. A failed run never touches p, the
// card or the skeptic; it only counts toward the first-pass grounding rate (C2). The spread of the
// passing runs is recorded on the card, in the shadow table and in ledger/; it is not a gate.
import type { AnalystOutput, RuleName } from "./llmSchemas.js";
import type { Verification } from "./verifier.js";

/** Default number of parallel analyst runs (D60: three runs did not narrow the spread and hit 429s). */
export const DEFAULT_ENSEMBLE_RUNS = 1;
export const MAX_ENSEMBLE_RUNS = 5;

/** A majority of the runs must pass: 1 of 1, 2 of 2, 2 of 3, 3 of 4, 3 of 5. */
export function minPassingRuns(runs: number): number {
  return Math.floor(runs / 2) + 1;
}

/** ENSEMBLE_RUNS from the environment: an integer 1..5, default 1. Anything else throws. */
export function ensembleRunsFrom(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["ENSEMBLE_RUNS"];
  if (raw === undefined || raw === "") return DEFAULT_ENSEMBLE_RUNS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ENSEMBLE_RUNS) throw new Error(`ENSEMBLE_RUNS must be an integer in [1, ${MAX_ENSEMBLE_RUNS}]`);
  return n;
}

export interface AnalystRun {
  readonly value: AnalystOutput;
  readonly verification: Verification;
  /** Descriptor of the model that produced the run (D68). */
  readonly model?: string | null;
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
  /** True when a majority of the runs passed and at least one rule has a sealed p. */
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

/** `attempted` is the number of runs asked for (a run lost to transport still counts against the majority). */
export function combineRuns(runs: readonly AnalystRun[], rules: readonly RuleName[], attempted: number = runs.length): Combined {
  const need = minPassingRuns(attempted);
  const passingIdx = runs.flatMap((r, i) => (r.verification.grounded ? [i] : []));
  const none: Combined = { ok: false, passing: passingIdx.length, perRule: [], chosen: -1 };
  if (passingIdx.length < need) return none;
  const perRule: RuleEnsemble[] = [];
  for (const rule of rules) {
    const ps = passingIdx.map((i) => pOf(runs[i] as AnalystRun, rule)).filter((x): x is number => x !== undefined);
    if (ps.length >= need) perRule.push({ rule, pBps: medianBps(ps), runs: ps, spreadBps: Math.max(...ps) - Math.min(...ps) });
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
