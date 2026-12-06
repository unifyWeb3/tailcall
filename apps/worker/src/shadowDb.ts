// Shadow-mode state in SQLite: watchlist, shadow calls, cards, LLM log, abstentions, LP counts.
// One writer (the worker). Statements are synchronous, so a SIGTERM between them leaves whole rows.
import { b1FromCounts } from "@tailcall/agent";
import type { Card, LlmExchange } from "@tailcall/agent";
import type { Db } from "@tailcall/data";

export interface WatchRow {
  readonly pool: string;
  readonly base_token: string;
  readonly dex: string | null;
  readonly source: string;
  readonly created_at_ms: number;
  readonly first_seen_ms: number;
  readonly last_checked_ms: number | null;
}

export interface ShadowCallRow {
  readonly id: number;
  readonly pool: string;
  readonly dex: string | null;
  readonly rule_id: number;
  readonly decided_at: number;
  readonly t0: number;
  readonly horizon_ts: number;
  readonly p_bps: number;
  readonly status: "OPEN" | "RESOLVED" | "UNRESOLVABLE";
  readonly outcome: number | null;
  readonly code: string | null;
  readonly attempts: number;
  readonly source: CallSource;
}

/** shadow: full pipeline; probe: constant forecaster (D67); dev: excluded from every report (D62). */
export type CallSource = "shadow" | "probe" | "dev" | "live";

export class ShadowDb {
  /**
   * B1 at a decision now (D70; docs/CLAIM_LEDGER.md section 4): the share of YES among this rule's
   * calls of `source` resolved so far in the run (from the clock start), clamped; 5000 when none.
   */
  b1Bps(ruleId: number, source: CallSource): number {
    const since = this.clockStartMs() ?? 0;
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(outcome = 1), 0) AS yes FROM shadow_calls WHERE rule_id = ? AND source = ? AND status = 'RESOLVED' AND decided_at * 1000 >= ?`)
      .get(ruleId, source, since) as { n: number; yes: number };
    return b1FromCounts(r.n, r.yes);
  }

  /** Aggregate scout funnel counts for one tick (D71). */
  logFunnel(tick: number, atMs: number, counts: Readonly<Record<string, number>>): void {
    const ins = this.db.prepare(`INSERT OR REPLACE INTO funnel (tick, at_ms, key, n) VALUES (?, ?, ?, ?)`);
    this.db.transaction(() => {
      for (const [k, n] of Object.entries(counts)) ins.run(tick, atMs, k, n);
    })();
  }

  /**
   * Per-rule filter counts in the funnel table (D75), keys `rule:<RULE>:<what>`: analysed (the rule
   * was open when the analyst stage was reached), the outcome (call, grounding_fail, skeptic_veto,
   * gate_fail, analyst_fail) and skeptic_reviewed. Counts only; no pool or value.
   */
  countRule(tick: number, atMs: number, rule: string, outcome: string, skepticReviewed: boolean): void {
    const up = this.db.prepare(`INSERT INTO funnel (tick, at_ms, key, n) VALUES (?, ?, ?, 1) ON CONFLICT(tick, key) DO UPDATE SET n = n + 1`);
    this.db.transaction(() => {
      for (const k of ["analysed", outcome, ...(skepticReviewed ? ["skeptic_reviewed"] : [])]) up.run(tick, atMs, `rule:${rule}:${k}`);
    })();
  }

  constructor(readonly db: Db) {}

  meta(k: string): string | undefined {
    return (this.db.prepare(`SELECT v FROM shadow_meta WHERE k = ?`).get(k) as { v: string } | undefined)?.v;
  }
  setMetaOnce(k: string, v: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO shadow_meta (k, v) VALUES (?, ?)`).run(k, v);
  }

  /** The shadow clock start: the explicit clock start if set, else the first tick ever. */
  clockStartMs(): number | null {
    const v = this.meta("clock_start_ms") ?? this.meta("started_at_ms");
    return v === undefined ? null : Number(v);
  }

  /**
   * Starts the shadow clock at `nowMs` (D62): reports count only rows from this time on. Cumulative
   * counters without timestamps (C2 grounding, per-DEX LP counts) are saved under a dated key and
   * reset, so nothing from before the clock start leaks into the report. Refuses while a worker's
   * heartbeat is fresher than `liveMs`.
   */
  startClock(nowMs: number, liveMs = 30_000): { ok: true; previous: number | null } | { ok: false; reason: string } {
    const hb = this.db.prepare(`SELECT at_ms, mode FROM heartbeat WHERE id = 1`).get() as { at_ms: number; mode: string } | undefined;
    if (hb && nowMs - hb.at_ms < liveMs) return { ok: false, reason: `a worker (${hb.mode}) beat ${Math.round((nowMs - hb.at_ms) / 1000)} s ago; stop it first` };
    const previous = this.clockStartMs();
    const tx = this.db.transaction(() => {
      const lp = this.db.prepare(`SELECT dex, pools_checked, add_events, remove_events FROM lp_dex_counts`).all();
      const set = this.db.prepare(`INSERT INTO shadow_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
      set.run(`before_clock_${nowMs}`, JSON.stringify({ previous_clock_start_ms: previous, grounding: this.meta("grounding") ?? null, lp_dex_counts: lp }));
      this.db.prepare(`DELETE FROM lp_dex_counts`).run();
      this.db.prepare(`DELETE FROM shadow_meta WHERE k = 'grounding'`).run();
      set.run("clock_start_ms", String(nowMs));
    });
    tx();
    return { ok: true, previous };
  }

  heartbeat(nowMs: number, mode: string): number {
    const prev = (this.db.prepare(`SELECT tick FROM heartbeat WHERE id = 1`).get() as { tick: number } | undefined)?.tick ?? 0;
    this.db.prepare(`INSERT INTO heartbeat (id, at_ms, mode, tick) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at_ms = excluded.at_ms, mode = excluded.mode, tick = excluded.tick`).run(nowMs, mode, prev + 1);
    return prev + 1;
  }
  touchHeartbeat(nowMs: number): void {
    this.db.prepare(`UPDATE heartbeat SET at_ms = ? WHERE id = 1`).run(nowMs);
  }

  watch(row: Omit<WatchRow, "last_checked_ms">): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO watchlist (pool, base_token, dex, source, created_at_ms, first_seen_ms) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(row.pool, row.base_token, row.dex, row.source, row.created_at_ms, row.first_seen_ms);
  }

  /** Pools old enough to be at least 30 minutes old at t0, not checked within `recheckMs`. */
  due(nowMs: number, minAgeMs: number, maxAgeMs: number, recheckMs: number, limit: number): WatchRow[] {
    return this.db
      .prepare(
        `SELECT * FROM watchlist WHERE created_at_ms <= ? AND created_at_ms >= ? AND (last_checked_ms IS NULL OR last_checked_ms <= ?)
         ORDER BY COALESCE(last_checked_ms, 0) ASC, created_at_ms DESC LIMIT ?`,
      )
      .all(nowMs - minAgeMs, nowMs - maxAgeMs, nowMs - recheckMs, limit) as WatchRow[];
  }
  checked(pool: string, nowMs: number): void {
    this.db.prepare(`UPDATE watchlist SET last_checked_ms = ? WHERE pool = ?`).run(nowMs, pool);
  }

  hasOpenCall(pool: string, ruleId: number): boolean {
    return this.db.prepare(`SELECT 1 FROM shadow_calls WHERE pool = ? AND rule_id = ? AND status = 'OPEN'`).get(pool, ruleId) !== undefined;
  }

  insertCard(card: Card, nowMs: number): number {
    return Number(
      this.db.prepare(`INSERT INTO cards (pool, dex, created_at_ms, mode, status, card_json) VALUES (?, ?, ?, ?, ?, ?)`).run(card.pool, card.dex, nowMs, card.mode, card.status, JSON.stringify(card)).lastInsertRowid,
    );
  }

  /** Running first-pass grounding tally (claim C2 reports the rate). */
  /**
   * C2 first-pass grounding: per analysis (round 1 had ≥ 2 passing runs) and per run (passing runs
   * over runs that answered in round 1). Failed runs feed only these counters (D57).
   */
  countGrounding(firstPass: boolean, round1: { answered: number; passed: number } | undefined): void {
    const cur = this.meta("grounding");
    const g = { analyses: 0, first_pass_grounded: 0, runs: 0, runs_passed: 0, ...(cur ? (JSON.parse(cur) as Partial<Record<string, number>>) : {}) };
    g.analyses++;
    if (firstPass) g.first_pass_grounded++;
    g.runs += round1?.answered ?? 0;
    g.runs_passed += round1?.passed ?? 0;
    this.db.prepare(`INSERT INTO shadow_meta (k, v) VALUES ('grounding', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(JSON.stringify(g));
  }

  insertCall(c: { pool: string; dex: string | null; ruleId: number; decidedAt: number; t0: number; horizonTs: number; pBps: number; pRuns: readonly number[]; spreadBps: number; gateBits: number; cardId: number; source?: CallSource; model?: string | null; modelIdHash?: string | null; rawPBps?: number | null; b1Bps?: number | null }): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO shadow_calls (pool, dex, rule_id, decided_at, t0, horizon_ts, p_bps, p_runs, spread_bps, gate_bits, lp_dex_listed, card_id, source, model, model_id_hash, raw_p_bps, b1_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.pool, c.dex, c.ruleId, c.decidedAt, c.t0, c.horizonTs, c.pBps, JSON.stringify(c.pRuns), c.spreadBps, c.gateBits, c.cardId, c.source ?? "shadow", c.model ?? null, c.modelIdHash ?? null, c.rawPBps ?? null, c.b1Bps ?? null);
    return r.changes === 1;
  }

  logTick(t: { tick: number; startedMs: number; endedMs: number; orderSeed: number | null; analysed: number; calls: number }): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO tick_log (tick, started_ms, ended_ms, order_seed, analysed, calls) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(t.tick, t.startedMs, t.endedMs, t.orderSeed, t.analysed, t.calls);
  }

  dueForResolution(nowSec: number, delaySecs: number, limit: number): ShadowCallRow[] {
    return this.db.prepare(`SELECT * FROM shadow_calls WHERE status = 'OPEN' AND horizon_ts + ? <= ? ORDER BY horizon_ts ASC LIMIT ?`).all(delaySecs, nowSec, limit) as ShadowCallRow[];
  }

  /** The one state transition of a shadow call: OPEN → RESOLVED | UNRESOLVABLE. Illegal moves throw. */
  finish(id: number, nowSec: number, r: { kind: "resolved"; outcome: 0 | 1; grid?: Readonly<Record<string, 0 | 1>> | null } | { kind: "unresolvable"; code: string }): void {
    const res =
      r.kind === "resolved"
        ? this.db.prepare(`UPDATE shadow_calls SET status = 'RESOLVED', outcome = ?, resolved_at = ?, grid_outcomes = ? WHERE id = ? AND status = 'OPEN'`).run(r.outcome, nowSec, r.grid ? JSON.stringify(r.grid) : null, id)
        : this.db.prepare(`UPDATE shadow_calls SET status = 'UNRESOLVABLE', code = ?, resolved_at = ? WHERE id = ? AND status = 'OPEN'`).run(r.code, nowSec, id);
    if (res.changes !== 1) throw new Error(`illegal shadow transition for call ${id}: not OPEN`);
  }
  attemptFailed(id: number, error: string): void {
    this.db.prepare(`UPDATE shadow_calls SET attempts = attempts + 1, last_error = ? WHERE id = ?`).run(error.slice(0, 200), id);
  }

  abstain(nowMs: number, stage: string, reason: string): void {
    this.db.prepare(`INSERT INTO abstentions (at_ms, stage, reason) VALUES (?, ?, ?)`).run(nowMs, stage, reason.slice(0, 300));
  }

  logLlm(nowMs: number, x: LlmExchange): void {
    this.db
      .prepare(
        `INSERT INTO llm_log (at_ms, purpose, model, mode, http_status, error, latency_ms, prompt_tokens, completion_tokens, request_json, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(nowMs, x.purpose, x.model, x.mode, x.httpStatus, x.error, x.latencyMs, x.promptTokens, x.completionTokens, JSON.stringify(x.request), x.content);
  }

  /** Counts each LP event once per (pool, event key); returns how many were new. */
  recordLpEvents(dex: string | null, pool: string, events: readonly { key: string; kind: "add" | "remove" }[], nowMs: number, newPool: boolean): number {
    const d = dex ?? "unknown";
    const ins = this.db.prepare(`INSERT OR IGNORE INTO lp_events_seen (dex, pool, event_key, kind, seen_at_ms) VALUES (?, ?, ?, ?, ?)`);
    let adds = 0;
    let removes = 0;
    const tx = this.db.transaction(() => {
      for (const e of events) {
        if (ins.run(d, pool, e.key, e.kind, nowMs).changes === 1) {
          if (e.kind === "add") adds++;
          else removes++;
        }
      }
      this.db
        .prepare(
          `INSERT INTO lp_dex_counts (dex, pools_checked, add_events, remove_events) VALUES (?, ?, ?, ?)
           ON CONFLICT(dex) DO UPDATE SET pools_checked = pools_checked + excluded.pools_checked, add_events = add_events + excluded.add_events, remove_events = remove_events + excluded.remove_events`,
        )
        .run(d, newPool ? 1 : 0, adds, removes);
    });
    tx();
    return adds + removes;
  }
}
