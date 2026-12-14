// results.json (docs/CLAIM_LEDGER.md sections 4 and 5; build prompt section 10; D72, D83). A pure
// function of the agent's on-chain Call accounts, the agent's counters, the ledger record count and
// one time, `as_of`: each call is taken in the state it had at `as_of` (its committed, revealed and
// final timestamps are on chain), so anyone who reads the same accounts and passes the same
// `as_of` gets the same bytes. Integer arithmetic for every headline number; the bootstrap uses
// IEEE doubles, which are deterministic for these operations.
import { BRIER_SCALE, brierE8 } from "./brier.js";
import { RULE_SPECS, type RuleName } from "./rules.js";
import { B0_BPS, b1Bps } from "./scoring.js";

/** One Call account as read from chain (all times unix seconds; 0 = not happened). */
export interface ChainCallView {
  readonly call_id: string;
  readonly rule_id: number;
  readonly t0: number;
  readonly horizon_ts: number;
  readonly committed_ts: number;
  readonly revealed_ts: number;
  readonly final_ts: number;
  readonly status: "Committed" | "Revealed" | "Resolved" | "Unresolvable";
  /** On-chain p, valid once revealed. */
  readonly p_bps: number;
  readonly outcome: boolean | null;
  readonly reason_code: number;
}

export interface ChaosSummary {
  /** Trials per mode and failpoint, e.g. "once after_store": [passed, total]. */
  readonly cells: Readonly<Record<string, readonly [number, number]>>;
  readonly program_sha256: string;
  readonly runs: readonly string[];
}

export interface ResultsInput {
  readonly program: string;
  readonly agent_pda: string;
  readonly as_of: number;
  /** `calls_committed` on the Agent account. */
  readonly calls_committed: number;
  readonly calls: readonly ChainCallView[];
  /** Number of call records in the ledger directory (C4). */
  readonly ledger_records: number;
  /** First-pass grounding per sealed call that recorded it (C2); null when no record carries it. */
  readonly grounding: { readonly sealed_with_record: number; readonly first_pass_grounded: number; readonly ungrounded_numerals: number } | null;
  readonly chaos: ChaosSummary | null;
}

/** Evaluation cut-off: 2026-12-14 12:00 UTC (docs/CLAIM_LEDGER.md section 4). */
export const EVALUATION_CUTOFF_TS = 1797249600;
export const RESOLVE_GRACE_SECS_SCORING = 21_600;
export const CREDIBILITY_K = 20;
export const BOOTSTRAP = { prng: "mulberry32", seed: 20261204, resamples: 10_000, interval: "percentile, nearest rank: sorted[ceil(0.025 R) - 1] and sorted[ceil(0.975 R) - 1]" } as const;

export type CallCategory = "pending" | "resolved" | "unresolvable" | "never_revealed";

const UNRESOLVABLE_NAMES: Readonly<Record<number, string>> = { 1: "GONE", 2: "API", 3: "INVALID", 4: "NO_DATA" };

/** The call's state at `asOf`, from its on-chain timestamps; null when it was not yet committed. */
export function categoryAt(c: ChainCallView, asOf: number): CallCategory | null {
  if (c.committed_ts <= 0 || c.committed_ts > asOf) return null;
  const revealed = c.revealed_ts > 0 && c.revealed_ts <= asOf;
  const final = c.final_ts > 0 && c.final_ts <= asOf;
  if (revealed && final && c.status === "Resolved") return "resolved";
  if (revealed && final && c.status === "Unresolvable") return "unresolvable";
  if (!revealed && asOf >= c.horizon_ts + RESOLVE_GRACE_SECS_SCORING) return "never_revealed";
  return "pending";
}

/** round_half_away_from_zero(1e6 · num / den) / 1e6, exact. */
export function ratio6(num: bigint, den: bigint): number {
  if (den === 0n) throw new RangeError("zero denominator");
  const neg = num < 0n !== den < 0n;
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = (a * 2_000_000n + b) / (2n * b);
  return Number(neg ? -q : q) / 1e6;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** Percentile bootstrap of BSS = 1 − Σmodel / Σbaseline over paired per-call scores. */
export function bootstrapBss(model: readonly bigint[], base: readonly bigint[]): { lo: number; hi: number } | null {
  const n = model.length;
  if (n === 0) return null;
  const m = model.map(Number);
  const b = base.map(Number);
  const next = mulberry32(BOOTSTRAP.seed);
  const out = new Float64Array(BOOTSTRAP.resamples);
  for (let r = 0; r < BOOTSTRAP.resamples; r++) {
    let sm = 0;
    let sb = 0;
    for (let i = 0; i < n; i++) {
      const j = Math.floor((next() * n) / 4294967296);
      sm += m[j] as number;
      sb += b[j] as number;
    }
    out[r] = 1 - sm / sb;
  }
  out.sort();
  const at = (q: number) => Math.round((out[Math.ceil(q * BOOTSTRAP.resamples) - 1] as number) * 1e6) / 1e6;
  return { lo: at(0.025), hi: at(0.975) };
}

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);
const bss = (model: readonly bigint[], base: readonly bigint[]): number | null => (model.length === 0 ? null : ratio6(sum(base) - sum(model), sum(base)));

export interface ScoredCall {
  readonly call_id: string;
  readonly rule: RuleName;
  readonly category: CallCategory;
  readonly t0: number;
  readonly horizon_ts: number;
  readonly p_bps: number | null;
  readonly outcome: 0 | 1 | null;
  readonly unresolvable_code: string | null;
  /** B1 for this call: YES share of the rule's calls resolved on chain before its t0. */
  readonly b1_bps: number;
  readonly brier_e8: string | null;
  readonly b1_brier_e8: string | null;
}

export function computeResults(input: ResultsInput): Record<string, unknown> {
  const asOf = input.as_of;
  const rules = Object.entries(RULE_SPECS).map(([id, s]) => ({ id: Number(id), name: s.name }));
  const views = input.calls
    .map((c) => ({ c, cat: categoryAt(c, asOf) }))
    .filter((x): x is { c: ChainCallView; cat: CallCategory } => x.cat !== null)
    .sort((a, b) => a.c.t0 - b.c.t0 || (BigInt(a.c.call_id) < BigInt(b.c.call_id) ? -1 : 1));
  const resolvedBefore = (ruleId: number, t: number) => views.filter((v) => v.cat === "resolved" && v.c.rule_id === ruleId && v.c.final_ts < t);

  const calls: ScoredCall[] = [];
  const perRule: Record<string, unknown> = {};
  const ruleStatus: Record<number, { evaluable: boolean; bss: number | null; lo: number | null; sensitivity: unknown }> = {};
  for (const rule of rules) {
    const mine = views.filter((v) => v.c.rule_id === rule.id);
    const model: bigint[] = [];
    const base1: bigint[] = [];
    const base0: bigint[] = [];
    const loo: bigint[] = [];
    const modelResolved: bigint[] = [];
    const voidYes: [bigint[], bigint[]] = [[], []];
    const voidNo: [bigint[], bigint[]] = [[], []];
    const resolved = mine.filter((v) => v.cat === "resolved");
    const yesAll = resolved.filter((v) => v.c.outcome === true).length;
    const codes: Record<string, number> = {};
    const neverRevealed: string[] = [];
    for (const { c, cat } of mine) {
      const prior = resolvedBefore(rule.id, c.t0);
      const b1 = b1Bps(prior.filter((v) => v.c.outcome === true).length, prior.length);
      let brier: bigint | null = null;
      let b1Brier: bigint | null = null;
      if (cat === "resolved") {
        const o = c.outcome === true;
        brier = brierE8(c.p_bps, o);
        b1Brier = brierE8(b1, o);
        model.push(brier);
        base1.push(b1Brier);
        base0.push(brierE8(B0_BPS, o));
        modelResolved.push(brier);
        loo.push(brierE8(b1Bps(yesAll - (o ? 1 : 0), resolved.length - 1), o));
        for (const arr of [voidYes, voidNo]) {
          arr[0].push(brier);
          arr[1].push(b1Brier);
        }
      } else if (cat === "never_revealed") {
        // D83: Brier 1.0 for us (section 2); the baseline gets its better case, as the outcome is unknown.
        brier = BRIER_SCALE;
        b1Brier = brierE8(b1, true) < brierE8(b1, false) ? brierE8(b1, true) : brierE8(b1, false);
        model.push(brier);
        base1.push(b1Brier);
        base0.push(brierE8(B0_BPS, true));
        neverRevealed.push(c.call_id);
      } else if (cat === "unresolvable") {
        const code = UNRESOLVABLE_NAMES[c.reason_code] ?? `code_${c.reason_code}`;
        codes[code] = (codes[code] ?? 0) + 1;
        // Sensitivity (section 4): the void call scored as YES, then as NO.
        voidYes[0].push(brierE8(c.p_bps, true));
        voidYes[1].push(brierE8(b1, true));
        voidNo[0].push(brierE8(c.p_bps, false));
        voidNo[1].push(brierE8(b1, false));
      }
      calls.push({
        call_id: c.call_id,
        rule: rule.name,
        category: cat,
        t0: c.t0,
        horizon_ts: c.horizon_ts,
        p_bps: c.revealed_ts > 0 && c.revealed_ts <= asOf ? c.p_bps : null,
        outcome: cat === "resolved" ? (c.outcome ? 1 : 0) : null,
        unresolvable_code: cat === "unresolvable" ? (UNRESOLVABLE_NAMES[c.reason_code] ?? `code_${c.reason_code}`) : null,
        b1_bps: b1,
        brier_e8: brier === null ? null : brier.toString(),
        b1_brier_e8: b1Brier === null ? null : b1Brier.toString(),
      });
    }
    const n = resolved.length;
    const b = bss(model, base1);
    const ci = bootstrapBss(model, base1);
    const w = ratio6(BigInt(n), BigInt(n + CREDIBILITY_K));
    const shrunk = model.length === 0 ? null : ratio6(BigInt(n) * (sum(base1) - sum(model)), BigInt(n + CREDIBILITY_K) * sum(base1));
    const evaluable = n >= 30 && yesAll >= 5 && n - yesAll >= 5;
    const sensitivity = { void_as_yes: bss(voidYes[0], voidYes[1]), void_as_no: bss(voidNo[0], voidNo[1]) };
    ruleStatus[rule.id] = { evaluable, bss: b, lo: ci?.lo ?? null, sensitivity };
    perRule[rule.name] = {
      rule_id: rule.id,
      sealed: mine.length,
      resolved: n,
      yes: yesAll,
      no: n - yesAll,
      unresolvable: mine.filter((v) => v.cat === "unresolvable").length,
      unresolvable_codes: codes,
      never_revealed: neverRevealed,
      pending: mine.filter((v) => v.cat === "pending").length,
      scored: model.length,
      bs_model_e8: model.length ? (sum(model) / BigInt(model.length)).toString() : null,
      bs_b1_e8: model.length ? (sum(base1) / BigInt(model.length)).toString() : null,
      bs_b0_e8: model.length ? (sum(base0) / BigInt(model.length)).toString() : null,
      bss: b,
      bss_ci95: ci,
      bss_vs_b0: bss(model, base0),
      bss_b1_leave_one_out: bss(modelResolved, loo),
      w,
      bss_shrunk: shrunk,
      sensitivity,
      evaluable,
    };
  }

  const final = asOf >= EVALUATION_CUTOFF_TS;
  const skill = (id: number): Record<string, unknown> => {
    const s = ruleStatus[id];
    if (!s || !s.evaluable || s.bss === null) return { status: "not evaluable", provisional: !final };
    const status = s.bss <= 0 ? "falsified" : s.lo !== null && s.lo > 0 ? "supported" : "not falsified, inconclusive";
    return { status, provisional: !final, bss: s.bss, ci95_lo: s.lo, sensitivity: s.sensitivity };
  };
  const sealed = views.length;
  const accounted = views.every((v) => v.cat !== "pending" || v.c.horizon_ts + RESOLVE_GRACE_SECS_SCORING > EVALUATION_CUTOFF_TS || !final);
  // Records are written at reveal, so a call still sealed (Committed) has none yet by design.
  const revealedAccounts = input.calls.filter((c) => c.status !== "Committed").length;
  const countsMatch = input.calls_committed === input.calls.length && revealedAccounts === input.ledger_records;
  const g = input.grounding;
  const chaosCells = input.chaos ? Object.values(input.chaos.cells) : [];
  const chaosTrials = chaosCells.reduce((a, [, t]) => a + t, 0);
  const chaosPassed = chaosCells.reduce((a, [p]) => a + p, 0);
  const claims = {
    C1: skill(1),
    C2:
      sealed < 30 || g === null || g.sealed_with_record < sealed
        ? { status: "not evaluable", provisional: !final, sealed, with_grounding_record: g?.sealed_with_record ?? 0 }
        : { status: g.ungrounded_numerals === 0 ? "supported" : "falsified", provisional: !final, ungrounded_numerals: g.ungrounded_numerals, first_pass_grounding_rate: ratio6(BigInt(g.first_pass_grounded), BigInt(g.sealed_with_record)) },
    C3:
      chaosTrials === 0 || !input.chaos
        ? { status: "not evaluable" }
        : { status: chaosPassed === chaosTrials ? "supported" : "falsified", trials: chaosTrials, passed: chaosPassed, cells: input.chaos.cells, program_sha256: input.chaos.program_sha256, runs: input.chaos.runs, where: "local validator" },
    C4:
      sealed < 30
        ? { status: "not evaluable", provisional: !final, sealed, counts_match: countsMatch }
        : { status: countsMatch && accounted ? "supported" : "falsified", provisional: !final, sealed, counts_match: countsMatch },
    C5: skill(2),
  };

  return {
    version: 1,
    generated_by: "pnpm results (packages/core/src/results.ts)",
    program: input.program,
    agent_pda: input.agent_pda,
    as_of: asOf,
    as_of_utc: new Date(asOf * 1000).toISOString(),
    cutoff: EVALUATION_CUTOFF_TS,
    final,
    definitions: {
      brier: "brier_e8 = (p_bps - 10000*o)^2; BS = mean over scored calls (resolved, plus never revealed at 1e8)",
      b1: "YES share of the rule's calls resolved on chain (final_ts) before the call's t0, bps, half up, clamped [100, 9900]; 5000 when none",
      bss: "1 - sum(model) / sum(B1), rounded half away from zero to 6 decimals",
      w: `n / (n + ${CREDIBILITY_K}), n = resolved calls of the rule; display only`,
      bss_shrunk: "w * bss (exact, then rounded); display only, never used for a claim status",
      never_revealed: "scored 1e8 for the model; B1 scored with its better outcome (D83)",
      bootstrap: BOOTSTRAP,
    },
    counts: { calls_committed: input.calls_committed, call_accounts: input.calls.length, ledger_records: input.ledger_records, sealed_as_of: sealed },
    rules: perRule,
    claims,
    calls: calls.sort((a, b) => a.t0 - b.t0 || (BigInt(a.call_id) < BigInt(b.call_id) ? -1 : 1)),
  };
}

/** The bytes that results.sha256 hashes. */
export function resultsBytes(r: Record<string, unknown>): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}
