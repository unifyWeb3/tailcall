// Shadow report: aggregates only. No pool address, token, price or any other Coingecko value
// appears here; only counts and rates of our own shadow calls, abstention reasons, per-DEX LP
// event counts (for the LP coverage list) and pipeline health.
import { RULE_SPECS, isRuleId } from "@tailcall/core";
import type { Db } from "@tailcall/data";

export interface RuleAgg {
  readonly rule: string;
  readonly calls: number;
  readonly open: number;
  readonly resolved: number;
  readonly yes: number;
  readonly no: number;
  /** YES share among resolved calls; null when none resolved. */
  readonly base_rate_yes: number | null;
  readonly unresolvable: number;
  /** Unresolvable share among finished (resolved + unresolvable) calls. */
  readonly void_rate: number | null;
  readonly void_codes: Readonly<Record<string, number>>;
  readonly mean_p_bps: number | null;
  /** Mean Brier of the shadow forecasts on resolved calls (×1e8 like brier_e8), for orientation only. */
  readonly mean_brier_e8: number | null;
  /** Spread (max − min) of the verifier-passing analyst runs per call, in bps (D57). */
  readonly spread_bps: { readonly calls: number; readonly mean: number | null; readonly median: number | null; readonly max: number | null };
}

export interface ShadowReport {
  readonly source: "shadow" | "probe";
  readonly generated_at: string;
  readonly shadow_started_at: string | null;
  readonly hours_running: number | null;
  readonly ticks: number;
  readonly last_heartbeat: string | null;
  readonly rules: readonly RuleAgg[];
  readonly lp_coverage: readonly { dex: string; pools_checked: number; add_events: number; remove_events: number; both_seen: boolean }[];
  readonly candidates: { readonly cards: number; readonly by_status: Readonly<Record<string, number>> };
  readonly abstentions_by_stage: Readonly<Record<string, number>>;
  readonly top_gate_failures: readonly { reason: string; count: number }[];
  /** Calls per producing model descriptor (D68 fallback chain); "(none)" for rows before D68. */
  readonly calls_by_model: Readonly<Record<string, number>>;
  readonly llm: { readonly calls: number; readonly failures: number; readonly median_latency_ms: number | null; readonly by_purpose: Readonly<Record<string, number>> };
  /**
   * C2 first-pass grounding. Per analysis: round 1 had ≥ 2 passing runs. Per run: passing runs over
   * runs that answered in round 1 (D57).
   */
  readonly grounding: {
    readonly analyses: number;
    readonly first_pass_grounded: number;
    readonly first_pass_rate: number | null;
    readonly runs: number;
    readonly runs_passed: number;
    readonly run_pass_rate: number | null;
  };
  /** Tick wall time from tick_log (ticks recorded since migration 4). */
  readonly tick_wall_ms: { readonly ticks: number; readonly p50: number | null; readonly p95: number | null; readonly max: number | null };
  readonly credits: { readonly since_start: number; readonly last_key_remaining: number | null; readonly monthly_credit: number | null };
}

const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** The shadow clock start (D62): `clock_start_ms` if set, else the first tick. */
export function clockStart(db: Db): number | null {
  const get = (k: string): string | undefined => (db.prepare(`SELECT v FROM shadow_meta WHERE k = ?`).get(k) as { v: string } | undefined)?.v;
  const v = get("clock_start_ms") ?? get("started_at_ms");
  return v === undefined ? null : Number(v);
}

/** Nearest-rank quantile of an ascending array. */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? null;
}

/**
 * ledger/shadow-spread.json: our own analyst outputs per shadow call (rule, times, sealed p, the
 * passing runs' p and spread, outcome). No pool, token, DEX or Coingecko value (terms-safe mode).
 */
export function buildSpreadLedger(db: Db, nowMs: number): { v: 1; generated_at: string; note: string; calls: unknown[] } {
  const rows = db
    .prepare(`SELECT id, rule_id, decided_at, t0, p_bps, raw_p_bps, b1_bps, model, p_runs, spread_bps, status, outcome, code FROM shadow_calls WHERE p_runs IS NOT NULL AND source = 'shadow' AND decided_at * 1000 >= ? ORDER BY id`)
    .all(clockStart(db) ?? 0) as { id: number; rule_id: number; decided_at: number; t0: number; p_bps: number; raw_p_bps: number | null; b1_bps: number | null; model: string | null; p_runs: string; spread_bps: number; status: string; outcome: number | null; code: string | null }[];
  return {
    v: 1,
    generated_at: new Date(nowMs).toISOString(),
    note: "Shadow mode (no chain writes). raw_p_bps is the median of the verifier-passing analyst runs (D57); p_runs are those runs; spread_bps = max - min. p_bps is the sealed p = b1_bps + K * (raw_p_bps - b1_bps) with K = CALIBRATION_K (D70; 1 = off, so p_bps = raw_p_bps). Rows before D70 have no logged B1; their raw p equals p_bps.",
    calls: rows.map((r) => ({
      shadow_id: r.id,
      rule: isRuleId(r.rule_id) ? RULE_SPECS[r.rule_id].name : String(r.rule_id),
      decided_at: r.decided_at,
      t0: r.t0,
      raw_p_bps: r.raw_p_bps ?? r.p_bps,
      b1_bps: r.b1_bps,
      p_bps: r.p_bps,
      model: r.model,
      p_runs: JSON.parse(r.p_runs) as number[],
      spread_bps: r.spread_bps,
      status: r.status,
      outcome: r.outcome,
      code: r.code,
    })),
  };
}

/** `source`: 'shadow' (full pipeline, default) or 'probe' (constant forecaster, own database, D67). */
export function buildReport(db: Db, nowMs: number, source: "shadow" | "probe" = "shadow"): ShadowReport {
  // Everything below counts only the run proper (D62): rows from the clock start on, and calls of
  // the given source (never 'dev').
  const startedMs = clockStart(db);
  const since = startedMs ?? 0;
  const hb = db.prepare(`SELECT at_ms, tick FROM heartbeat WHERE id = 1`).get() as { at_ms: number; tick: number } | undefined;

  const rules: RuleAgg[] = [];
  for (const id of [1, 2]) {
    if (!isRuleId(id)) continue;
    const rows = db.prepare(`SELECT status, outcome, code, p_bps, spread_bps FROM shadow_calls WHERE rule_id = ? AND source = ? AND decided_at * 1000 >= ?`).all(id, source, since) as { status: string; outcome: number | null; code: string | null; p_bps: number; spread_bps: number | null }[];
    const spreads = rows.map((r) => r.spread_bps).filter((x): x is number => x !== null).sort((a, b) => a - b);
    const resolved = rows.filter((r) => r.status === "RESOLVED");
    const yes = resolved.filter((r) => r.outcome === 1).length;
    const unres = rows.filter((r) => r.status === "UNRESOLVABLE");
    const codes: Record<string, number> = {};
    for (const u of unres) codes[u.code ?? "?"] = (codes[u.code ?? "?"] ?? 0) + 1;
    const finished = resolved.length + unres.length;
    const brier = resolved.map((r) => (r.p_bps - 10_000 * (r.outcome ?? 0)) ** 2);
    rules.push({
      rule: RULE_SPECS[id].name,
      calls: rows.length,
      open: rows.filter((r) => r.status === "OPEN").length,
      resolved: resolved.length,
      yes,
      no: resolved.length - yes,
      base_rate_yes: resolved.length ? r4(yes / resolved.length) : null,
      unresolvable: unres.length,
      void_rate: finished ? r4(unres.length / finished) : null,
      void_codes: codes,
      mean_p_bps: rows.length ? Math.round(rows.reduce((a, r) => a + r.p_bps, 0) / rows.length) : null,
      mean_brier_e8: brier.length ? Math.round(brier.reduce((a, b) => a + b, 0) / brier.length) : null,
      spread_bps: {
        calls: spreads.length,
        mean: spreads.length ? Math.round(spreads.reduce((a, b) => a + b, 0) / spreads.length) : null,
        median: quantile(spreads, 0.5),
        max: spreads.length ? (spreads[spreads.length - 1] ?? null) : null,
      },
    });
  }

  const lp = (db.prepare(`SELECT dex, pools_checked, add_events, remove_events FROM lp_dex_counts ORDER BY pools_checked DESC, dex`).all() as { dex: string; pools_checked: number; add_events: number; remove_events: number }[]).map((r) => ({
    ...r,
    both_seen: r.add_events > 0 && r.remove_events > 0,
  }));

  const byStatus: Record<string, number> = {};
  for (const r of db.prepare(`SELECT COALESCE(status, '?') AS s, COUNT(*) AS n FROM cards WHERE created_at_ms >= ? GROUP BY s`).all(since) as { s: string; n: number }[]) byStatus[r.s] = r.n;
  const cardsTotal = (db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE created_at_ms >= ?`).get(since) as { n: number }).n;

  const stages: Record<string, number> = {};
  for (const r of db.prepare(`SELECT stage, COUNT(*) AS n FROM abstentions WHERE at_ms >= ? GROUP BY stage`).all(since) as { stage: string; n: number }[]) stages[r.stage] = r.n;
  const gateFails = (db.prepare(`SELECT reason, COUNT(*) AS n FROM abstentions WHERE at_ms >= ? AND (stage LIKE 'gate:%' OR stage = 'universe') GROUP BY reason ORDER BY n DESC LIMIT 12`).all(since) as { reason: string; n: number }[]).map((r) => ({ reason: r.reason, count: r.n }));

  const byModel: Record<string, number> = {};
  for (const m of db.prepare(`SELECT COALESCE(model, '(none)') AS model, COUNT(*) AS n FROM shadow_calls WHERE source = ? AND decided_at * 1000 >= ? GROUP BY 1 ORDER BY 1`).all(source, since) as { model: string; n: number }[]) byModel[m.model] = m.n;
  const llmRows = db.prepare(`SELECT purpose, error, latency_ms FROM llm_log WHERE at_ms >= ?`).all(since) as { purpose: string; error: string | null; latency_ms: number }[];
  const lat = llmRows.filter((r) => r.error === null).map((r) => r.latency_ms).sort((a, b) => a - b);
  const byPurpose: Record<string, number> = {};
  for (const r of llmRows) byPurpose[r.purpose] = (byPurpose[r.purpose] ?? 0) + 1;

  const g = db.prepare(`SELECT v FROM shadow_meta WHERE k = 'grounding'`).get() as { v: string } | undefined;
  const grounding = { analyses: 0, first_pass_grounded: 0, runs: 0, runs_passed: 0, ...(g ? (JSON.parse(g.v) as Partial<Record<string, number>>) : {}) };
  const walls = (db.prepare(`SELECT ended_ms - started_ms AS ms FROM tick_log WHERE started_ms >= ? ORDER BY ms`).all(since) as { ms: number }[]).map((r) => r.ms);

  const credits = startedMs === null ? 0 : (db.prepare(`SELECT COALESCE(SUM(credits), 0) AS n FROM credit_log WHERE at_ms >= ?`).get(startedMs) as { n: number }).n;
  const key = db.prepare(`SELECT remaining, monthly_credit FROM key_status WHERE id = 1`).get() as { remaining: number; monthly_credit: number } | undefined;

  return {
    source,
    generated_at: new Date(nowMs).toISOString(),
    shadow_started_at: startedMs === null ? null : new Date(startedMs).toISOString(),
    hours_running: startedMs === null ? null : Math.round(((nowMs - startedMs) / 3_600_000) * 100) / 100,
    ticks: hb?.tick ?? 0,
    last_heartbeat: hb ? new Date(hb.at_ms).toISOString() : null,
    rules,
    lp_coverage: lp,
    candidates: { cards: cardsTotal, by_status: byStatus },
    abstentions_by_stage: stages,
    top_gate_failures: gateFails,
    calls_by_model: byModel,
    llm: { calls: llmRows.length, failures: llmRows.filter((r) => r.error !== null).length, median_latency_ms: lat.length ? (lat[Math.floor(lat.length / 2)] ?? null) : null, by_purpose: byPurpose },
    grounding: {
      ...grounding,
      first_pass_rate: grounding.analyses ? r4(grounding.first_pass_grounded / grounding.analyses) : null,
      run_pass_rate: grounding.runs ? r4(grounding.runs_passed / grounding.runs) : null,
    },
    tick_wall_ms: { ticks: walls.length, p50: quantile(walls, 0.5), p95: quantile(walls, 0.95), max: walls.length ? (walls[walls.length - 1] ?? null) : null },
    credits: { since_start: credits, last_key_remaining: key?.remaining ?? null, monthly_credit: key?.monthly_credit ?? null },
  };
}
