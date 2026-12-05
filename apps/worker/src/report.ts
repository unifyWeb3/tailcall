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
}

export interface ShadowReport {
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
  readonly llm: { readonly calls: number; readonly failures: number; readonly median_latency_ms: number | null; readonly by_purpose: Readonly<Record<string, number>> };
  readonly grounding: { readonly analyses: number; readonly first_pass_grounded: number; readonly first_pass_rate: number | null };
  readonly credits: { readonly since_start: number; readonly last_key_remaining: number | null; readonly monthly_credit: number | null };
}

const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

export function buildReport(db: Db, nowMs: number): ShadowReport {
  const started = (db.prepare(`SELECT v FROM shadow_meta WHERE k = 'started_at_ms'`).get() as { v: string } | undefined)?.v;
  const startedMs = started === undefined ? null : Number(started);
  const hb = db.prepare(`SELECT at_ms, tick FROM heartbeat WHERE id = 1`).get() as { at_ms: number; tick: number } | undefined;

  const rules: RuleAgg[] = [];
  for (const id of [1, 2]) {
    if (!isRuleId(id)) continue;
    const rows = db.prepare(`SELECT status, outcome, code, p_bps FROM shadow_calls WHERE rule_id = ?`).all(id) as { status: string; outcome: number | null; code: string | null; p_bps: number }[];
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
    });
  }

  const lp = (db.prepare(`SELECT dex, pools_checked, add_events, remove_events FROM lp_dex_counts ORDER BY pools_checked DESC, dex`).all() as { dex: string; pools_checked: number; add_events: number; remove_events: number }[]).map((r) => ({
    ...r,
    both_seen: r.add_events > 0 && r.remove_events > 0,
  }));

  const byStatus: Record<string, number> = {};
  for (const r of db.prepare(`SELECT COALESCE(status, '?') AS s, COUNT(*) AS n FROM cards GROUP BY s`).all() as { s: string; n: number }[]) byStatus[r.s] = r.n;
  const cardsTotal = (db.prepare(`SELECT COUNT(*) AS n FROM cards`).get() as { n: number }).n;

  const stages: Record<string, number> = {};
  for (const r of db.prepare(`SELECT stage, COUNT(*) AS n FROM abstentions GROUP BY stage`).all() as { stage: string; n: number }[]) stages[r.stage] = r.n;
  const gateFails = (db.prepare(`SELECT reason, COUNT(*) AS n FROM abstentions WHERE stage LIKE 'gate:%' OR stage = 'universe' GROUP BY reason ORDER BY n DESC LIMIT 12`).all() as { reason: string; n: number }[]).map((r) => ({ reason: r.reason, count: r.n }));

  const llmRows = db.prepare(`SELECT purpose, error, latency_ms FROM llm_log`).all() as { purpose: string; error: string | null; latency_ms: number }[];
  const lat = llmRows.filter((r) => r.error === null).map((r) => r.latency_ms).sort((a, b) => a - b);
  const byPurpose: Record<string, number> = {};
  for (const r of llmRows) byPurpose[r.purpose] = (byPurpose[r.purpose] ?? 0) + 1;

  const g = db.prepare(`SELECT v FROM shadow_meta WHERE k = 'grounding'`).get() as { v: string } | undefined;
  const grounding = g ? (JSON.parse(g.v) as { analyses: number; first_pass_grounded: number }) : { analyses: 0, first_pass_grounded: 0 };

  const credits = startedMs === null ? 0 : (db.prepare(`SELECT COALESCE(SUM(credits), 0) AS n FROM credit_log WHERE at_ms >= ?`).get(startedMs) as { n: number }).n;
  const key = db.prepare(`SELECT remaining, monthly_credit FROM key_status WHERE id = 1`).get() as { remaining: number; monthly_credit: number } | undefined;

  return {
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
    llm: { calls: llmRows.length, failures: llmRows.filter((r) => r.error !== null).length, median_latency_ms: lat.length ? (lat[Math.floor(lat.length / 2)] ?? null) : null, by_purpose: byPurpose },
    grounding: { ...grounding, first_pass_rate: grounding.analyses ? r4(grounding.first_pass_grounded / grounding.analyses) : null },
    credits: { since_start: credits, last_key_remaining: key?.remaining ?? null, monthly_credit: key?.monthly_credit ?? null },
  };
}
