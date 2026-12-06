// Data report (D71): aggregates only. No pool id, token text or Coingecko value appears in it.
// For the probe shadow (D67) and the full-pipeline shadow, from each run's clock start:
//   1. base rates per rule with n and Wilson 95% intervals, void rates and codes, LP coverage per DEX;
//   2. calls per hour, a projection of resolved calls per rule by the evaluation cut-off, and, below
//      the target, the volume each gate relaxation would add (from the aggregate scout funnel and
//      the abstention counts);
//   3. calibration: raw p against outcomes in buckets of 1,000 bps, per model;
//   4. base rates under the candidate-threshold grid and the fixed selection rule
//      (docs/PROPOSAL_RULE_THRESHOLDS.md): a proposal input, never applied by this code.
import { isRuleId, LP_CAP_GRID_USD, NO_CRASH_FLOOR_GRID_PCT, RULE_SPECS } from "@tailcall/core";
import type { Db } from "@tailcall/data";
import { buildReport, clockStart, type ShadowReport } from "./report.js";

export type Source = "probe" | "shadow";

/** Evaluation cut-off of the claim ledger (docs/CLAIM_LEDGER.md section 4). */
export const CUTOFF_MS = Date.parse("2026-12-14T12:00:00Z");
/** Calls per rule the projection is compared against. */
export const TARGET_RESOLVED = 60;
/** Assumed first sealed call for the projection (M3/M4 not started; stated in the report). */
export const ASSUMED_FIRST_SEAL_MS = Date.parse("2026-12-10T00:00:00Z");
/** Sealed calls run on Actions: a tick every 13 min, at most 3 candidates per tick. */
export const ACTIONS_CANDIDATES_PER_HOUR = (3 * 60) / 13;
/** Below this much active time the rates are not used for a projection. */
export const MIN_ACTIVE_HOURS = 6;
/** A call resolves at horizon (t0 + 1 h, t0 ≥ decision + 3 min) + 10 min; 75 min covers it. */
const RESOLVE_LAG_MS = 75 * 60_000;
/** Gaps between ticks longer than this count as downtime (the machine was off or asleep). */
const MAX_TICK_GAP_MS = 15 * 60_000;
const Z95 = 1.959964;
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const r1 = (x: number): number => Math.round(x * 10) / 10;

/** Wilson score interval for k successes in n trials; null when n = 0. */
export function wilson(k: number, n: number, z = Z95): { lo: number; hi: number } | null {
  if (n === 0) return null;
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { lo: r4(Math.max(0, centre - half)), hi: r4(Math.min(1, centre + half)) };
}

interface RuleRates {
  readonly rule: string;
  readonly calls: number;
  readonly open: number;
  readonly resolved: number;
  readonly yes: number;
  readonly no: number;
  readonly base_rate_yes: number | null;
  readonly wilson95: { lo: number; hi: number } | null;
  readonly unresolvable: number;
  /** Unresolvable over closed calls (resolved + unresolvable). */
  readonly void_rate: number | null;
  readonly void_codes: Readonly<Record<string, number>>;
}

interface Volume {
  readonly clock_start: string | null;
  readonly wall_hours: number;
  /** Hours covered by ticks (gaps over 15 min excluded). */
  readonly active_hours: number;
  readonly ticks: number;
  readonly downtime: readonly { from: string; to: string; minutes: number }[];
  readonly calls_per_active_hour: Readonly<Record<string, number | null>>;
  readonly analysed_per_active_hour: number | null;
}

interface Projection {
  readonly rule: string;
  readonly resolved_now: number;
  readonly open_now: number;
  /** This shadow, if it kept ticking at its current rate until the cut-off. */
  readonly shadow_resolved_by_cutoff: number | null;
  /**
   * Sealed calls resolved by the cut-off: from the assumed first seal, at the observed calls per
   * analysed candidate and void rate, with candidates capped at the Actions cadence. Null when
   * there is too little active time to estimate a rate.
   */
  readonly sealed_resolved_by_cutoff: number | null;
  readonly below_target: boolean | null;
}

interface Relaxation {
  readonly change: string;
  readonly evidence: string;
  /** Extra resolved calls per rule by the cut-off, at the current call rate per candidate. */
  readonly extra_resolved_by_cutoff: Readonly<Record<string, number>>;
}

interface CalibrationBucket {
  readonly bucket: string;
  readonly n: number;
  readonly yes: number;
  readonly mean_raw_p_bps: number;
  readonly observed_yes: number;
  readonly wilson95: { lo: number; hi: number } | null;
}

export interface SourceSection {
  readonly source: Source;
  readonly base_rates: readonly RuleRates[];
  readonly lp_coverage: ShadowReport["lp_coverage"];
  readonly volume: Volume;
  readonly projection: readonly Projection[];
  readonly relaxations: readonly Relaxation[];
  readonly funnel_ticks: number;
  readonly funnel_per_active_hour: Readonly<Record<string, number>>;
  readonly calibration: readonly { model: string; rule: string; buckets: readonly CalibrationBucket[] }[];
  readonly threshold_grid: readonly ThresholdGrid[];
}

export interface GridValueRate {
  readonly value: number;
  readonly yes: number;
  readonly base_rate_yes: number | null;
  readonly wilson95: { lo: number; hi: number } | null;
}

export interface ThresholdGrid {
  readonly rule: string;
  readonly unit: "USD removal cap" | "% retention floor";
  readonly current: number;
  /** Resolved calls of the rule carrying grid outcomes. */
  readonly n: number;
  readonly values: readonly GridValueRate[];
  readonly selection: { readonly value: number; readonly step: 1 | 2; readonly changes_rule: boolean; readonly note: string } | null;
}

/**
 * The fixed selection rule (docs/PROPOSAL_RULE_THRESHOLDS.md): step 1, the value closest to the
 * current threshold with a base rate in [20%, 80%] and n ≥ 30; else step 2, the base rate closest
 * to 50% (ties to the value closer to the current threshold). Outcome base rates only.
 */
export function selectThreshold(values: readonly GridValueRate[], current: number, n: number): ThresholdGrid["selection"] {
  const rated = values.filter((v): v is GridValueRate & { base_rate_yes: number } => v.base_rate_yes !== null);
  if (rated.length === 0) return null;
  const byDistance = (a: { value: number }, b: { value: number }): number => Math.abs(a.value - current) - Math.abs(b.value - current);
  const step1 = n >= 30 ? rated.filter((v) => v.base_rate_yes >= 0.2 && v.base_rate_yes <= 0.8).sort(byDistance) : [];
  const pick = step1[0];
  if (pick) return { value: pick.value, step: 1, changes_rule: pick.value !== current, note: `n = ${n}; base rate ${pick.base_rate_yes}` };
  const step2 = [...rated].sort((a, b) => Math.abs(a.base_rate_yes - 0.5) - Math.abs(b.base_rate_yes - 0.5) || byDistance(a, b))[0] as GridValueRate & { base_rate_yes: number };
  return { value: step2.value, step: 2, changes_rule: step2.value !== current, note: `n = ${n}${n < 30 ? " (< 30: indicative only)" : ""}; no value in 20–80% with n ≥ 30; base rate ${step2.base_rate_yes} is closest to 50%` };
}

export interface DataReport {
  readonly generated_at: string;
  readonly cutoff: string;
  readonly target_resolved_per_rule: number;
  readonly note: string;
  readonly sections: readonly SourceSection[];
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16) + "Z";

function ticksOf(db: Db, since: number): { starts: number[]; analysed: number } {
  const rows = db.prepare(`SELECT started_ms, analysed FROM tick_log WHERE started_ms >= ? ORDER BY started_ms`).all(since) as { started_ms: number; analysed: number }[];
  return { starts: rows.map((r) => r.started_ms), analysed: rows.reduce((a, r) => a + r.analysed, 0) };
}

export function buildSourceSection(db: Db, source: Source, nowMs: number, cutoffMs = CUTOFF_MS): SourceSection {
  const rep = buildReport(db, nowMs, source);
  const since = clockStart(db) ?? 0;

  // 1. Base rates.
  const base_rates: RuleRates[] = rep.rules.map((r) => {
    const closed = r.resolved + r.unresolvable;
    return {
      rule: r.rule,
      calls: r.calls,
      open: r.open,
      resolved: r.resolved,
      yes: r.yes,
      no: r.no,
      base_rate_yes: r.resolved ? r4(r.yes / r.resolved) : null,
      wilson95: wilson(r.yes, r.resolved),
      unresolvable: r.unresolvable,
      void_rate: closed ? r4(r.unresolvable / closed) : null,
      void_codes: r.void_codes,
    };
  });

  // 2. Volume over active time.
  const { starts, analysed } = ticksOf(db, since);
  let activeMs = 0;
  const downtime: { from: string; to: string; minutes: number }[] = [];
  for (let i = 1; i < starts.length; i++) {
    const gap = (starts[i] as number) - (starts[i - 1] as number);
    if (gap <= MAX_TICK_GAP_MS) activeMs += gap;
    else downtime.push({ from: iso(starts[i - 1] as number), to: iso(starts[i] as number), minutes: Math.round(gap / 60_000) });
  }
  const last = starts.at(-1);
  if (last !== undefined) activeMs += Math.min(MAX_TICK_GAP_MS, Math.max(0, nowMs - last));
  const activeH = activeMs / 3_600_000;
  const perH = (n: number): number | null => (activeH > 0 ? r4(n / activeH) : null);
  const callsPerH: Record<string, number | null> = {};
  for (const r of rep.rules) callsPerH[r.rule] = perH(r.calls);

  // Projections. Shadow: resolved now + open that resolve + new calls decided before the cut-off
  // less the resolution lag, at the active-hour rate. Sealed: from the assumed first seal, with
  // candidates per hour capped at the Actions cadence.
  const enough = activeH >= MIN_ACTIVE_HOURS;
  const decideHours = Math.max(0, (cutoffMs - RESOLVE_LAG_MS - nowMs) / 3_600_000);
  const sealHours = Math.max(0, (cutoffMs - RESOLVE_LAG_MS - Math.max(nowMs, ASSUMED_FIRST_SEAL_MS)) / 3_600_000);
  const candPerH = activeH > 0 ? analysed / activeH : 0;
  const sealedCandPerH = Math.min(candPerH, ACTIONS_CANDIDATES_PER_HOUR);
  const projection: Projection[] = base_rates.map((r) => {
    const keep = r.void_rate === null ? 1 : 1 - r.void_rate;
    const rate = callsPerH[r.rule] ?? 0;
    const perCand = analysed > 0 ? r.calls / analysed : 0;
    const shadow = enough ? Math.floor(r.resolved + r.open * keep + rate * decideHours * keep) : null;
    const sealed = enough ? Math.floor(sealedCandPerH * perCand * sealHours * keep) : null;
    return { rule: r.rule, resolved_now: r.resolved, open_now: r.open, shadow_resolved_by_cutoff: shadow, sealed_resolved_by_cutoff: sealed, below_target: sealed === null ? null : sealed < TARGET_RESOLVED };
  });

  // Funnel (aggregate counts per tick, D71) and pipeline abstentions.
  const funnelRows = db.prepare(`SELECT key, SUM(n) AS n, COUNT(DISTINCT tick) AS ticks FROM funnel WHERE at_ms >= ? GROUP BY key`).all(since) as { key: string; n: number; ticks: number }[];
  const funnelTicks = (db.prepare(`SELECT COUNT(DISTINCT tick) AS t, MIN(at_ms) AS first FROM funnel WHERE at_ms >= ?`).get(since) as { t: number; first: number | null });
  // Funnel rates use only the time since the funnel existed.
  const funnelH = funnelTicks.first === null ? 0 : activeHoursBetween(starts, Math.max(funnelTicks.first, since), nowMs);
  const funnel_per_active_hour: Record<string, number> = {};
  for (const f of funnelRows) funnel_per_active_hour[f.key] = funnelH > 0 ? r4(f.n / funnelH) : 0;
  const abst = db.prepare(`SELECT stage, reason, COUNT(*) AS n FROM abstentions WHERE at_ms >= ? GROUP BY 1, 2`).all(since) as { stage: string; reason: string; n: number }[];

  // Extra resolved calls per rule if `perHour` more candidates reached the pipeline.
  const callsPerCandidate: Record<string, number> = {};
  for (const r of rep.rules) callsPerCandidate[r.rule] = analysed > 0 ? r.calls / analysed : 0;
  const keepOf = (rule: string): number => {
    const v = base_rates.find((b) => b.rule === rule)?.void_rate ?? null;
    return v === null ? 1 : 1 - v;
  };
  const extra = (candidatesPerHour: number, rules: readonly string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const r of rep.rules) out[r.rule] = rules.includes(r.rule) ? Math.floor(candidatesPerHour * (callsPerCandidate[r.rule] ?? 0) * sealHours * keepOf(r.rule)) : 0;
    return out;
  };
  const both = rep.rules.map((r) => r.rule);
  const fh = (k: string): number => funnel_per_active_hour[k] ?? 0;
  const relaxations: Relaxation[] = [
    {
      change: "Raise the per-tick candidate cap on Actions (3 per 13-min tick) so no eligible pool is dropped",
      evidence: `${r4(candPerH)} candidates per active hour reach the pipeline here (5-min ticks) vs at most ${r4(ACTIONS_CANDIDATES_PER_HOUR)} on Actions; ${fh("cap_dropped")} eligible pools per active hour are dropped by this shadow's own cap`,
      extra_resolved_by_cutoff: extra(Math.max(0, candPerH - ACTIONS_CANDIDATES_PER_HOUR) + fh("cap_dropped"), both),
    },
    { change: "Reserve floor 10,000 → 5,000 USD", evidence: `${fh("pass_if:reserve>=5000")} pool checks per active hour fail only the reserve floor and have at least 5,000`, extra_resolved_by_cutoff: extra(fh("pass_if:reserve>=5000"), both) },
    { change: "Quote-side liquidity floor 2,500 → 1,000 USD", evidence: `${fh("pass_if:quote_liquidity>=1000")} per active hour`, extra_resolved_by_cutoff: extra(fh("pass_if:quote_liquidity>=1000"), both) },
    { change: "Buyers plus sellers in the last hour 10 → 5", evidence: `${fh("pass_if:txns_h1>=5")} per active hour`, extra_resolved_by_cutoff: extra(fh("pass_if:txns_h1>=5"), both) },
  ];
  // Pipeline level: liquidity_events failures block NO_CRASH too, though only LP_HOLD needs it.
  const lpe = abst.filter((a) => a.stage === "gate:NO_CRASH_1H" && a.reason.startsWith("completeness: liquidity_events")).reduce((s, a) => s + a.n, 0);
  if (activeH > 0) {
    const perHour = lpe / activeH;
    const nc = Math.floor(perHour * sealHours * keepOf("NO_CRASH_1H"));
    relaxations.push({ change: "Require liquidity_events only for LP_HOLD_1H (completeness gate)", evidence: `${r4(perHour)} NO_CRASH candidates per active hour blocked only by a liquidity_events failure`, extra_resolved_by_cutoff: { LP_HOLD_1H: 0, NO_CRASH_1H: nc } });
  }
  for (const stage of ["grounding", "skeptic"] as const) {
    for (const rule of both) {
      const n = abst.filter((a) => a.stage === `gate:${rule}` && a.reason.startsWith(`${stage}:`)).reduce((s, a) => s + a.n, 0);
      if (n === 0 || activeH === 0) continue;
      relaxations.push({ change: `${stage} gate on ${rule} (not proposed: it guards the claims; listed for scale only)`, evidence: `${r4(n / activeH)} per active hour`, extra_resolved_by_cutoff: { ...Object.fromEntries(both.map((r) => [r, 0])), [rule]: Math.floor((n / activeH) * sealHours * keepOf(rule)) } });
    }
  }

  // 3. Calibration: raw p against outcomes, per model and rule.
  const cal = db
    .prepare(`SELECT COALESCE(model, CASE WHEN source = 'probe' THEN 'constant-5000' ELSE '(model not recorded)' END) AS model, rule_id, COALESCE(raw_p_bps, p_bps) AS p, outcome FROM shadow_calls WHERE source = ? AND status = 'RESOLVED' AND decided_at * 1000 >= ?`)
    .all(source, since) as { model: string; rule_id: number; p: number; outcome: number }[];
  const groups = new Map<string, { model: string; rule: string; rows: { p: number; o: number }[] }>();
  for (const c of cal) {
    const rule = isRuleId(c.rule_id) ? RULE_SPECS[c.rule_id].name : String(c.rule_id);
    const k = `${c.model}|${rule}`;
    const g = groups.get(k) ?? { model: c.model, rule, rows: [] };
    g.rows.push({ p: c.p, o: c.outcome });
    groups.set(k, g);
  }
  const calibration = [...groups.values()]
    .sort((a, b) => (a.model + a.rule < b.model + b.rule ? -1 : 1))
    .map((g) => {
      const buckets: CalibrationBucket[] = [];
      for (let lo = 0; lo < 10_000; lo += 1000) {
        const inB = g.rows.filter((r) => r.p >= lo && (r.p < lo + 1000 || (lo === 9000 && r.p <= 10_000)));
        if (inB.length === 0) continue;
        const yes = inB.filter((r) => r.o === 1).length;
        buckets.push({ bucket: `${lo}-${lo + 999}`, n: inB.length, yes, mean_raw_p_bps: Math.round(inB.reduce((s, r) => s + r.p, 0) / inB.length), observed_yes: r4(yes / inB.length), wilson95: wilson(yes, inB.length) });
      }
      return { model: g.model, rule: g.rule, buckets };
    });

  // 4. Candidate-threshold grid (proposal input, not applied).
  const gridRows = db.prepare(`SELECT rule_id, grid_outcomes FROM shadow_calls WHERE source = ? AND status = 'RESOLVED' AND grid_outcomes IS NOT NULL AND decided_at * 1000 >= ?`).all(source, since) as { rule_id: number; grid_outcomes: string }[];
  const threshold_grid: ThresholdGrid[] = [
    { ruleId: 1, rule: "LP_HOLD_1H", unit: "USD removal cap" as const, grid: LP_CAP_GRID_USD as readonly number[], current: 5000 },
    { ruleId: 2, rule: "NO_CRASH_1H", unit: "% retention floor" as const, grid: NO_CRASH_FLOOR_GRID_PCT as readonly number[], current: 50 },
  ].map((g) => {
    const rows = gridRows.filter((x) => x.rule_id === g.ruleId).map((x) => JSON.parse(x.grid_outcomes) as Record<string, 0 | 1>);
    const n = rows.length;
    const values = g.grid.map((v) => {
      const yes = rows.filter((o) => o[String(v)] === 1).length;
      return { value: v, yes, base_rate_yes: n ? r4(yes / n) : null, wilson95: wilson(yes, n) };
    });
    return { rule: g.rule, unit: g.unit, current: g.current, n, values, selection: selectThreshold(values, g.current, n) };
  });

  return {
    source,
    base_rates,
    lp_coverage: rep.lp_coverage,
    volume: { clock_start: since ? new Date(since).toISOString() : null, wall_hours: r1((nowMs - since) / 3_600_000), active_hours: r1(activeH), ticks: starts.length, downtime, calls_per_active_hour: callsPerH, analysed_per_active_hour: perH(analysed) },
    projection,
    relaxations,
    funnel_ticks: funnelTicks.t,
    funnel_per_active_hour,
    calibration,
    threshold_grid,
  };
}

function activeHoursBetween(starts: readonly number[], fromMs: number, toMs: number): number {
  const s = starts.filter((t) => t >= fromMs);
  let ms = 0;
  for (let i = 1; i < s.length; i++) {
    const gap = (s[i] as number) - (s[i - 1] as number);
    if (gap <= MAX_TICK_GAP_MS) ms += gap;
  }
  const last = s.at(-1);
  if (last !== undefined) ms += Math.min(MAX_TICK_GAP_MS, Math.max(0, toMs - last));
  return ms / 3_600_000;
}

export function buildDataReport(dbs: { shadow: Db; probe: Db | null }, nowMs: number, cutoffMs = CUTOFF_MS): DataReport {
  return {
    generated_at: new Date(nowMs).toISOString(),
    cutoff: new Date(cutoffMs).toISOString(),
    target_resolved_per_rule: TARGET_RESOLVED,
    note: `Aggregates only (shadow mode, no chain writes). Base rates are shares of YES among resolved calls with Wilson 95% intervals. Rates are per active hour (gaps between ticks over 15 min excluded). The sealed projection assumes the first sealed call at ${new Date(ASSUMED_FIRST_SEAL_MS).toISOString().slice(0, 16)}Z, Actions ticks every 13 min with at most 3 candidates each, and this shadow's calls per candidate and void rate; it ignores the LP coverage gate, which sealed LP_HOLD_1H calls also need. No projection is made below ${MIN_ACTIVE_HOURS} active hours. Funnel counts are pool checks (a pool is re-checked hourly), so relaxation gains are upper bounds.`,
    sections: [...(dbs.probe ? [buildSourceSection(dbs.probe, "probe", nowMs, cutoffMs)] : []), buildSourceSection(dbs.shadow, "shadow", nowMs, cutoffMs)],
  };
}

const pct = (x: number | null): string => (x === null ? "–" : `${Math.round(x * 1000) / 10}%`);
const ci = (w: { lo: number; hi: number } | null): string => (w ? `${pct(w.lo)}–${pct(w.hi)}` : "–");

export function dataReportMarkdown(r: DataReport): string {
  const L: string[] = [`# Data report, ${r.generated_at.slice(0, 16)}Z (aggregates only)`, "", r.note, "", `Cut-off ${r.cutoff.slice(0, 16)}Z; target ${r.target_resolved_per_rule} resolved calls per rule.`];
  for (const s of r.sections) {
    const v = s.volume;
    L.push("", `## ${s.source === "probe" ? "Probe shadow (constant p = 5000, D67)" : "Full-pipeline shadow"}`, "");
    L.push(`Clock start ${v.clock_start ?? "–"}; ${v.wall_hours} h wall, ${v.active_hours} h active, ${v.ticks} ticks.` + (v.downtime.length ? ` Downtime: ${v.downtime.map((d) => `${d.from}–${d.to} (${d.minutes} min)`).join("; ")}.` : ""));
    L.push("", "### 1. Base rates", "", "| Rule | Calls | Open | Resolved n | YES | Base rate | Wilson 95% | Void | Void rate | Void codes |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const b of s.base_rates) L.push(`| ${b.rule} | ${b.calls} | ${b.open} | ${b.resolved} | ${b.yes} | ${pct(b.base_rate_yes)} | ${ci(b.wilson95)} | ${b.unresolvable} | ${pct(b.void_rate)} | ${Object.entries(b.void_codes).map(([k, n]) => `${k} ${n}`).join(", ") || "–"} |`);
    L.push("", "LP coverage per DEX:", "", "| DEX | Pools checked | Add events | Remove events | Both seen |", "|---|---|---|---|---|");
    for (const c of s.lp_coverage) L.push(`| ${c.dex} | ${c.pools_checked} | ${c.add_events} | ${c.remove_events} | ${c.both_seen ? "yes" : "no"} |`);
    if (s.lp_coverage.length === 0) L.push("| – | 0 | 0 | 0 | – |");
    L.push("", "### 2. Volume and projection", "", `Calls per active hour: ${Object.entries(v.calls_per_active_hour).map(([k, x]) => `${k} ${x ?? "–"}`).join(", ")}; candidates analysed per active hour: ${v.analysed_per_active_hour ?? "–"}.`);
    if (v.active_hours < MIN_ACTIVE_HOURS) L.push("", `Insufficient data for a projection: ${v.active_hours} active hours (< ${MIN_ACTIVE_HOURS}).`);
    L.push("", "| Rule | Resolved now | Open | Shadow, resolved by cut-off | Sealed, resolved by cut-off | Below target |", "|---|---|---|---|---|---|");
    for (const p of s.projection) L.push(`| ${p.rule} | ${p.resolved_now} | ${p.open_now} | ${p.shadow_resolved_by_cutoff ?? "–"} | ${p.sealed_resolved_by_cutoff ?? "–"} | ${p.below_target === null ? "–" : p.below_target ? "yes" : "no"} |`);
    if (s.projection.some((p) => p.below_target !== false)) {
      L.push("", `Relaxations (estimates, not applied; funnel over ${s.funnel_ticks} ticks):`, "", "| Change | Evidence | Extra resolved by cut-off |", "|---|---|---|");
      for (const x of s.relaxations) L.push(`| ${x.change} | ${x.evidence} | ${Object.entries(x.extra_resolved_by_cutoff).map(([k, n]) => `${k} +${n}`).join(", ")} |`);
    }
    L.push("", "### 3. Calibration (raw p vs outcomes, 1,000 bps buckets)", "");
    if (s.calibration.length === 0) L.push("No resolved calls yet.");
    for (const c of s.calibration) {
      L.push(`${c.model}, ${c.rule}:`, "", "| Bucket (bps) | n | YES | Mean raw p | Observed YES | Wilson 95% |", "|---|---|---|---|---|---|");
      for (const b of c.buckets) L.push(`| ${b.bucket} | ${b.n} | ${b.yes} | ${b.mean_raw_p_bps} | ${pct(b.observed_yes)} | ${ci(b.wilson95)} |`);
      L.push("");
    }
    L.push("", `### 4. Candidate-threshold grid (${s.source === "probe" ? "selection basis" : "for information; the selection uses the probe"})`, "");
    for (const g of s.threshold_grid) {
      L.push(`${g.rule}, ${g.unit} (current ${g.current}), n = ${g.n}:`, "", "| Value | YES | Base rate | Wilson 95% |", "|---|---|---|---|");
      for (const v of g.values) L.push(`| ${v.value}${v.value === g.current ? " (current)" : ""} | ${v.yes} | ${pct(v.base_rate_yes)} | ${ci(v.wilson95)} |`);
      L.push("", g.selection ? `Selection: ${g.selection.value} (step ${g.selection.step}; ${g.selection.changes_rule ? "would need a new rule_id by addendum" : "no change"}). ${g.selection.note}.` : "Selection: none (no resolved call with grid outcomes yet).", "");
    }
  }
  return `${L.join("\n")}\n`;
}
