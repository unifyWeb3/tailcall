// Shadow runner end to end on SYNTHETIC data: scout → agent → shadow calls → resolution →
// aggregates-only report → 24 h purge.
import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";
import { createLogger, seededRng, type ProviderRequest, type Runtime } from "@tailcall/data";
import { LLM_BREAKER_COOLDOWN_MS, LLM_BREAKER_THRESHOLD, LLM_HEALTH_TIMEOUT_MS, LLM_PRIMARY_HEALTH_ATTEMPTS, LLM_PRIMARY_HEALTH_TIMEOUT_MS, LLM_TIMEOUT_MS, LlmClient, samplePools, type LlmFetch, SyntheticProvider, SyntheticStatus, type AnalystOutput, type SyntheticPool } from "@tailcall/agent";
import { harness, seedKeyStatus, type Harness } from "../../../packages/data/test/helpers.js";
import { fakeLlm } from "../../../packages/agent/test/fakeLlm.js";
import { buildReport, buildSpreadLedger } from "../src/report.js";
import { ASSUMED_FIRST_SEAL_MS, buildDataReport, buildSourceSection, dataReportMarkdown, selectThreshold, wilson } from "../src/dataReport.js";
import { DEFAULT_SCOUT, orderSeedOf, seededShuffle } from "../src/scout.js";
import { ShadowDb } from "../src/shadowDb.js";
import { ONCE_TICK_BUDGET_MS, shadowTick, type TickConfig } from "../src/tick.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let h: Harness | undefined;
afterEach(() => h?.cleanup());

const cfg: TickConfig = { maxCandidates: 3, cycleCredits: 500, resolveLimit: 50, rules: ["LP_HOLD_1H", "NO_CRASH_1H"], scout: DEFAULT_SCOUT, llmMode: "json_schema" };

interface World {
  pool: SyntheticPool;
  /** Resolution-time behaviour. */
  ohlcvStatus: number;
  crashLow: number | null;
  lpPages: { kind: "add" | "remove"; usd: string; dt: number }[][];
}

function listBody(p: SyntheticPool, nowSec: number): unknown {
  return {
    data: [
      {
        id: `solana_${p.pool}`,
        type: "pool",
        attributes: { address: p.pool, pool_created_at: new Date((nowSec - p.ageMin * 60) * 1000).toISOString(), reserve_in_usd: p.reserveUsd },
        relationships: { dex: { data: { id: p.dex } }, base_token: { data: { id: `solana_${p.baseToken}` } } },
      },
    ],
  };
}

function setup(world: World): { rt: Runtime; sdb: ShadowDb; llm: LlmClient; t: { t0?: number } } {
  const t: { t0?: number } = {};
  h = harness((clock) => {
    const nowSec = (): number => Math.floor(clock.nowMs() / 1000);
    const live = (): SyntheticPool => ({ ...world.pool, nowSec: nowSec() });
    const override = (req: ProviderRequest): unknown => {
      const p = live();
      if (req.endpoint.endsWith("/new_pools")) return req.params["page"] === "1" ? listBody(p, nowSec()) : { data: [] };
      if (req.endpoint.endsWith("/trending_pools")) return { data: [] };
      if (req.endpoint.includes("/pools/multi/")) {
        const d = listBody(p, nowSec()) as { data: { attributes: Record<string, unknown> }[] };
        const a = d.data[0]?.attributes ?? {};
        Object.assign(a, { quote_token_liquidity_usd: p.quoteLiquidityUsd, transactions: { h1: { buyers: p.buyersH1, sellers: p.sellersH1 } } });
        return d;
      }
      if (req.params["before_timestamp"] !== undefined) {
        if (world.ohlcvStatus !== 200) return new SyntheticStatus(world.ohlcvStatus);
        const horizon = Number(req.params["before_timestamp"]);
        const t0 = horizon - 3600;
        const list: number[][] = [];
        for (let ts = horizon - 60; ts >= t0 - 1200; ts -= 60) {
          const low = ts >= t0 && world.crashLow !== null && ts === t0 + 1200 ? world.crashLow : 0.0004;
          list.push([ts, 0.00042, 0.00043, low, 0.00042, 5]);
        }
        return { data: { attributes: { ohlcv_list: list } } };
      }
      if (req.endpoint.endsWith("/liquidity_events") && t.t0 !== undefined) {
        const page = req.params["cursor"] === undefined ? 0 : Number(req.params["cursor"]);
        const evs = world.lpPages[page] ?? [];
        return {
          data: evs.map((e, i) => ({ attributes: { block_timestamp: new Date(((t.t0 ?? 0) + e.dt) * 1000).toISOString(), kind: e.kind, base_token_amount: "1", quote_token_amount: "1", volume_in_usd: e.usd, tx_hash: `tx${page}-${i}` } })),
          meta: { next_cursor: page + 1 < world.lpPages.length ? String(page + 1) : null },
        };
      }
      return undefined;
    };
    return new SyntheticProvider(clock, new Map([[world.pool.pool, world.pool]]), override);
  });
  seedKeyStatus(h);
  const hh = h;
  const analyst = (p: SyntheticPool): AnalystOutput => ({
    calls: [{ rule: "LP_HOLD_1H", p_bps: 8000 }, { rule: "NO_CRASH_1H", p_bps: 9000 }],
    claims: [
      { feature: "reserve_usd", text: "Reserve is $48.3k.", asserted_value: p.reserveUsd, comparator: "eq", tolerance: "0" },
      { feature: "mint_authority", text: "Mint authority is revoked.", asserted_value: "no", comparator: "eq", tolerance: "0" },
    ],
    summary: "Steady pool.",
  });
  const { fetch } = fakeLlm((role) => (role === "planner" ? { requests: [] } : role === "analyst" ? analyst(world.pool) : { verdicts: [{ rule: "LP_HOLD_1H", veto: false, reason: "ok" }, { rule: "NO_CRASH_1H", veto: false, reason: "ok" }] }));
  const sdb = new ShadowDb(hh.db);
  const llm = new LlmClient({ baseUrl: "https://llm.invalid/v1", model: "test-model", timeoutMs: 1000 }, "fake-llm-key-000000", fetch, hh.clock, (x) => sdb.logLlm(hh.clock.nowMs(), x));
  const rt: Runtime = { db: hh.db, store: hh.store, credits: hh.credits, client: hh.client, provider: new SyntheticProvider(hh.clock, new Map()), close: () => {} };
  return { rt, sdb, llm, t };
}

const quiet = pino({ level: "silent" });
const pool = (): SyntheticPool => ({ ...(samplePools(0)[0] as SyntheticPool), ageMin: 40 });

describe("shadow runner (synthetic)", () => {
  it("scouts, calls both rules, resolves after horizon, reports aggregates only, purges at 24 h", async () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: 0.0001, lpPages: [[{ kind: "remove", usd: "100", dt: 600 }, { kind: "add", usd: "900", dt: 300 }, { kind: "add", usd: "5", dt: -60 }]] };
    const { rt, sdb, llm, t } = setup(world);
    const deps = { rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once" as const, seeded: seededRng };

    const s1 = await shadowTick(deps, cfg);
    expect(s1).toMatchObject({ listed: 1, prefiltered: 1, analysed: 1, calls: 2, errors: 0 });
    const calls = h!.db.prepare(`SELECT * FROM shadow_calls ORDER BY rule_id`).all() as { t0: number; horizon_ts: number; status: string }[];
    expect(calls).toHaveLength(2);
    t.t0 = calls[0]?.t0;

    // Same pool next tick: dedupe (open calls) and the recheck window keep it out.
    h!.clock.advance(5 * 60_000);
    expect((await shadowTick(deps, cfg)).calls).toBe(0);

    // Before horizon + 10 min nothing resolves; after it both do.
    h!.clock.advance(((calls[0]?.horizon_ts ?? 0) + 600) * 1000 - h!.clock.nowMs());
    const s3 = await shadowTick(deps, cfg);
    expect(s3.resolve).toEqual({ resolved: 2, unresolvable: 0, retried: 0 });
    // The resolved pool is due again after an hour, so this tick also opens two new calls.
    const done = h!.db.prepare(`SELECT rule_id, status, outcome FROM shadow_calls ORDER BY id LIMIT 2`).all();
    expect(done).toEqual([
      { rule_id: 1, status: "RESOLVED", outcome: 1 }, // 100 USD removed < 5000; adds do not count
      { rule_id: 2, status: "RESOLVED", outcome: 0 }, // low 0.0001 < half of 0.00042
    ]);

    const report = buildReport(h!.db, h!.clock.nowMs());
    expect(report.rules.find((r) => r.rule === "LP_HOLD_1H")).toMatchObject({ calls: 2, open: 1, resolved: 1, yes: 1, base_rate_yes: 1, void_rate: 0 });
    expect(report.rules.find((r) => r.rule === "NO_CRASH_1H")).toMatchObject({ resolved: 1, yes: 0, base_rate_yes: 0 });
    expect(report.lp_coverage).toEqual([{ dex: "synthetic-dex", pools_checked: 1, add_events: 2, remove_events: 1, both_seen: true }]);
    expect(report.grounding).toMatchObject({ analyses: 2, first_pass_grounded: 2, first_pass_rate: 1, runs: 2, runs_passed: 2, run_pass_rate: 1 });
    // D57: each call stores the passing runs' p and their spread; the report aggregates the spread.
    expect(h!.db.prepare(`SELECT p_runs, spread_bps FROM shadow_calls ORDER BY id LIMIT 1`).get()).toEqual({ p_runs: "[8000]", spread_bps: 0 });
    expect(report.rules.find((r) => r.rule === "LP_HOLD_1H")?.spread_bps).toEqual({ calls: 2, mean: 0, median: 0, max: 0 });
    // Every tick is timed.
    expect(report.tick_wall_ms.ticks).toBe(3);
    expect(report.tick_wall_ms.p95).not.toBeNull();
    // The ledger/ spread record is our own output only: no pool, token or Coingecko value.
    const ledger = buildSpreadLedger(h!.db, h!.clock.nowMs());
    expect(ledger.calls).toHaveLength(4);
    expect(ledger.calls[0]).toMatchObject({ rule: "LP_HOLD_1H", p_bps: 8000, p_runs: [8000], spread_bps: 0, status: "RESOLVED", outcome: 1 });
    const ledgerText = JSON.stringify(ledger);
    for (const secret of [world.pool.pool, world.pool.baseToken, world.pool.symbol, world.pool.reserveUsd, world.pool.dex]) expect(ledgerText).not.toContain(secret);
    expect(report.llm.calls).toBe(6); // per analysis: planner 1 + analyst 1 (ENSEMBLE_RUNS default) + skeptic 1
    // D75 per-rule filter counts (aggregates): two analyses, both rules reviewed and called each time.
    const filters = buildSourceSection(h!.db, "shadow", h!.clock.nowMs()).filters;
    expect(filters.find((f) => f.rule === "LP_HOLD_1H")).toMatchObject({ analysed: 2, calls: 2, skeptic_reviewed: 2, skeptic_veto: 0, grounding_fail: 0, grounding_failure_rate: 0, skeptic_veto_rate: 0, call_rate: 1 });
    const text = JSON.stringify(report);
    for (const secret of [world.pool.pool, world.pool.baseToken, world.pool.symbol, world.pool.reserveUsd, "48.3k"]) expect(text).not.toContain(secret);

    // 24 h later: card contents, LLM transcripts, watchlist and LP event keys are gone; aggregates stay.
    // The calls opened at the resolve tick resolve now too; their pool shows no new LP events.
    world.lpPages = [];
    h!.clock.advance(25 * 3_600_000);
    await shadowTick(deps, { ...cfg, maxCandidates: 0 });
    expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE card_json IS NOT NULL`).get()).toEqual({ n: 0 });
    expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM llm_log WHERE content IS NOT NULL OR request_json IS NOT NULL`).get()).toEqual({ n: 0 });
    expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM lp_events_seen`).get()).toEqual({ n: 0 });
    // The scout re-lists the pool this tick; only rows older than 24 h must be gone.
    expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM watchlist WHERE first_seen_ms < ?`).get(h!.clock.nowMs() - 24 * 3_600_000)).toEqual({ n: 0 });
    expect(buildReport(h!.db, h!.clock.nowMs()).lp_coverage[0]).toMatchObject({ add_events: 2, remove_events: 1 });
  });

  it("resolution failures retry, then become Unresolvable API after horizon + 6 h; 404 is GONE", async () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: null, lpPages: [] };
    const { rt, sdb, llm } = setup(world);
    const deps = { rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once" as const, seeded: seededRng };
    const noScout = { ...cfg, maxCandidates: 0, rules: ["NO_CRASH_1H"] as const };
    await shadowTick(deps, { ...cfg, rules: ["NO_CRASH_1H"] });
    const c = h!.db.prepare(`SELECT id, horizon_ts FROM shadow_calls`).get() as { id: number; horizon_ts: number };
    world.ohlcvStatus = 500;
    h!.clock.advance((c.horizon_ts + 700) * 1000 - h!.clock.nowMs());
    expect((await shadowTick(deps, noScout)).resolve).toEqual({ resolved: 0, unresolvable: 0, retried: 1 });
    expect(h!.db.prepare(`SELECT status, attempts, last_error FROM shadow_calls WHERE id = ?`).get(c.id)).toEqual({ status: "OPEN", attempts: 1, last_error: "API: HttpStatusError" });
    h!.clock.advance(6 * 3_600_000);
    expect((await shadowTick(deps, noScout)).resolve).toEqual({ resolved: 0, unresolvable: 1, retried: 0 });
    expect(h!.db.prepare(`SELECT status, code FROM shadow_calls WHERE id = ?`).get(c.id)).toEqual({ status: "UNRESOLVABLE", code: "API" });

    // A second call whose pool is gone at resolution: GONE at the first attempt.
    sdb.insertCall({ pool: "GonePool", dex: "d", ruleId: 2, decidedAt: 1, t0: 300, horizonTs: 3900, pBps: 5000, pRuns: [5000, 5000], spreadBps: 0, gateBits: 1, cardId: 0 });
    world.ohlcvStatus = 404;
    await shadowTick(deps, noScout);
    expect(h!.db.prepare(`SELECT status, code FROM shadow_calls WHERE pool = 'GonePool'`).get()).toEqual({ status: "UNRESOLVABLE", code: "GONE" });
  });

  it("a shadow call moves only OPEN → final; a second finish throws", () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: null, lpPages: [] };
    const { sdb } = setup(world);
    sdb.insertCall({ pool: "P", dex: "d", ruleId: 2, decidedAt: 1, t0: 300, horizonTs: 3900, pBps: 5000, pRuns: [5000, 5000], spreadBps: 0, gateBits: 1, cardId: 0 });
    const id = (h!.db.prepare(`SELECT id FROM shadow_calls`).get() as { id: number }).id;
    sdb.finish(id, 5000, { kind: "resolved", outcome: 1 });
    expect(() => sdb.finish(id, 5001, { kind: "unresolvable", code: "API" })).toThrow(/illegal/);
    expect(sdb.insertCall({ pool: "P", dex: "d", ruleId: 2, decidedAt: 1, t0: 300, horizonTs: 3900, pBps: 5000, pRuns: [5000, 5000], spreadBps: 0, gateBits: 1, cardId: 0 })).toBe(false);
  });

  it("candidate order: seeded shuffle from the tick's start minute, not liquidity (addendum 2026-12-05)", () => {
    // Same minute, same seed, same order; the order is a permutation of the input.
    expect(orderSeedOf(Date.UTC(2026, 11, 7, 18, 0, 59))).toBe(orderSeedOf(Date.UTC(2026, 11, 7, 18, 0, 0)));
    expect(orderSeedOf(Date.UTC(2026, 11, 7, 18, 1, 0))).toBe(orderSeedOf(Date.UTC(2026, 11, 7, 18, 0, 0)) + 1);
    const xs = Array.from({ length: 10 }, (_, i) => `pool${i}`);
    const seed = orderSeedOf(Date.UTC(2026, 11, 7, 18, 0, 0));
    expect(seededShuffle(xs, seededRng(seed))).toEqual(seededShuffle(xs, seededRng(seed)));
    expect([...seededShuffle(xs, seededRng(seed))].sort()).toEqual(xs);
    expect(xs).toEqual(Array.from({ length: 10 }, (_, i) => `pool${i}`)); // input untouched
    // Over 1,000 tick minutes, the first of 10 candidates (say the most liquid) leads about 10% of
    // the time, not always.
    let first = 0;
    for (let m = 0; m < 1000; m++) if (seededShuffle(xs, seededRng(seed + m))[0] === "pool0") first++;
    expect(first).toBeGreaterThan(60);
    expect(first).toBeLessThan(140);
  });

  it("D62: dev calls and rows before the shadow clock start are left out of every report", async () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: 0.0001, lpPages: [[{ kind: "remove", usd: "100", dt: 600 }, { kind: "add", usd: "900", dt: 300 }]] };
    const { rt, sdb, llm, t } = setup(world);
    const deps = { rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once" as const, seeded: seededRng };

    // Before the clock: two calls, then marked as dev (made with an overridden model).
    await shadowTick(deps, cfg);
    const pre = h!.db.prepare(`SELECT id, t0, horizon_ts FROM shadow_calls ORDER BY id`).all() as { id: number; t0: number; horizon_ts: number }[];
    expect(pre).toHaveLength(2);
    t.t0 = pre[0]?.t0;
    h!.db.prepare(`UPDATE shadow_calls SET source = 'dev' WHERE id IN (${pre.map((r) => r.id).join(",")})`).run();
    sdb.abstain(h!.clock.nowMs(), "llm", "no LLM configured");

    // The clock refuses while a worker is beating, then starts once it is quiet.
    expect(sdb.startClock(h!.clock.nowMs())).toMatchObject({ ok: false });
    h!.clock.advance(60_000);
    const clockAt = h!.clock.nowMs();
    expect(sdb.startClock(clockAt)).toMatchObject({ ok: true });
    expect(sdb.clockStartMs()).toBe(clockAt);

    // The dev calls resolve after the clock start, but feed no shadow aggregate.
    h!.clock.advance(((pre[0]?.horizon_ts ?? 0) + 600) * 1000 - h!.clock.nowMs());
    await shadowTick(deps, { ...cfg, maxCandidates: 0 });
    expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM shadow_calls WHERE status = 'RESOLVED'`).get()).toEqual({ n: 2 });

    const report = buildReport(h!.db, h!.clock.nowMs());
    expect(report.shadow_started_at).toBe(new Date(clockAt).toISOString());
    for (const r of report.rules) expect(r).toMatchObject({ calls: 0, resolved: 0, open: 0 });
    expect(report.lp_coverage).toEqual([]);
    expect(report.abstentions_by_stage).toEqual({});
    expect(report.candidates.cards).toBe(0);
    expect(report.llm.calls).toBe(0);
    expect(report.grounding).toMatchObject({ analyses: 0, runs: 0 });
    expect(buildSpreadLedger(h!.db, h!.clock.nowMs()).calls).toEqual([]);
    // The pre-clock counters are kept under a dated key, not lost.
    expect(sdb.meta(`before_clock_${clockAt}`)).toContain("lp_dex_counts");
  });

  it("public job logs: a --once tick prints only ids and aggregates, never a Coingecko-sourced value", async () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: 0.0001, lpPages: [[{ kind: "remove", usd: "123.45", dt: 600 }, { kind: "add", usd: "987.65", dt: 300 }]] };
    const { rt, sdb, llm, t } = setup(world);
    const lines: string[] = [];
    // Everything the worker can log, at the most verbose level, through the real logger factory.
    const log = createLogger(["fake-llm-key-000000"], { write: (l: string) => void lines.push(l) }, "trace");
    const deps = { rt, sdb, llm, clock: h!.clock, log, mode: "once" as const, seeded: seededRng };
    const printed: string[] = [];
    const tick = async (c: TickConfig): Promise<void> => {
      printed.push(JSON.stringify(await shadowTick(deps, c))); // what main prints for --once
    };
    await tick(cfg); // scout, analyse, two calls
    const calls = h!.db.prepare(`SELECT t0, horizon_ts FROM shadow_calls`).all() as { t0: number; horizon_ts: number }[];
    t.t0 = calls[0]?.t0;
    h!.clock.advance(((calls[0]?.horizon_ts ?? 0) + 600) * 1000 - h!.clock.nowMs());
    await tick({ ...cfg, maxCandidates: 0 }); // resolve both
    world.ohlcvStatus = 500;
    sdb.insertCall({ pool: world.pool.pool, dex: world.pool.dex, ruleId: 2, decidedAt: 1, t0: 300, horizonTs: 3900, pBps: 5000, pRuns: [5000], spreadBps: 0, gateBits: 1, cardId: 0 });
    await tick({ ...cfg, maxCandidates: 0 }); // an error path: retried resolution
    // The Coingecko client logs through the harness logger (debug level); main shares one logger.
    const clientLines = h!.logs.flatMap((l) => l.split("\n")).filter((l) => l.trim() !== "");
    const all = [...printed, ...lines, ...clientLines];
    const out = all.join("\n");
    expect(clientLines.length).toBeGreaterThan(5);
    expect(lines.length).toBeGreaterThan(0);

    // No Coingecko-sourced value: market numbers, token text, event amounts, candle prices.
    const p = world.pool;
    const values = [p.name, p.symbol, p.reserveUsd, p.quoteLiquidityUsd, String(p.priceUsd), p.priceChangeH1, p.volumeH1, String(p.gtScore), p.top10Pct, String(p.holdersCount), "123.45", "987.65", "0.00042", "0.0001", "48.3k"];
    const outNoTime = out.replace(/"time":\d+/g, '"time":0');
    for (const v of values) expect(outNoTime, v).not.toContain(v);
    // Only allowlisted keys: ids, statuses, counts and timings.
    const allowed = new Set(["level", "time", "pid", "hostname", "app", "msg", "endpoint", "status", "fetchId", "attempts", "attempt", "credits", "kind", "retryAfterMs", "err", "sig", "calls", "llmCalls", "failedRuns",
      "tick", "purged", "files", "cards", "llm", "resolve", "resolved", "unresolvable", "retried", "listed", "prefiltered", "analysed", "creditsThisTick", "errors",
      // D79: which of our models answered a call (our own configuration, never p).
      "rule", "model"]);
    const keysOf = (o: unknown): string[] => (o !== null && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => [k, ...keysOf(v)]) : []);
    for (const l of all) for (const k of keysOf(JSON.parse(l))) expect(allowed.has(k), `${k} in ${l.slice(0, 120)}`).toBe(true);
  });

  it("D67 probe tick: constant forecaster, no LLM, calls tagged probe, separate probe report", async () => {
    const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: 0.0001, lpPages: [[{ kind: "remove", usd: "100", dt: 600 }, { kind: "add", usd: "900", dt: 300 }]] };
    const { rt, sdb, t } = setup(world);
    const deps = { rt, sdb, llm: null, clock: h!.clock, log: quiet, mode: "once" as const, seeded: seededRng, probe: true };
    const s1 = await shadowTick(deps, { ...cfg, probe: true });
    expect(s1).toMatchObject({ analysed: 1, calls: 2, errors: 0 });
    const rows = h!.db.prepare(`SELECT rule_id, p_bps, source FROM shadow_calls ORDER BY rule_id`).all();
    expect(rows).toEqual([{ rule_id: 1, p_bps: 5000, source: "probe" }, { rule_id: 2, p_bps: 5000, source: "probe" }]);
    expect(h!.db.prepare(`SELECT mode FROM heartbeat`).get()).toEqual({ mode: "probe-once" });
    const calls = h!.db.prepare(`SELECT t0, horizon_ts FROM shadow_calls`).all() as { t0: number; horizon_ts: number }[];
    t.t0 = calls[0]?.t0;
    h!.clock.advance(((calls[0]?.horizon_ts ?? 0) + 600) * 1000 - h!.clock.nowMs());
    await shadowTick(deps, { ...cfg, probe: true, maxCandidates: 0 });
    const probe = buildReport(h!.db, h!.clock.nowMs(), "probe");
    expect(probe.source).toBe("probe");
    expect(probe.rules.find((r) => r.rule === "LP_HOLD_1H")).toMatchObject({ calls: 1, resolved: 1, yes: 1, mean_p_bps: 5000 });
    expect(probe.rules.find((r) => r.rule === "NO_CRASH_1H")).toMatchObject({ calls: 1, resolved: 1, yes: 0 });
    expect(probe.lp_coverage).toEqual([{ dex: "synthetic-dex", pools_checked: 1, add_events: 1, remove_events: 1, both_seen: true }]);
    expect(probe.llm.calls).toBe(0);
    // The full-shadow report of the same database counts none of them.
    for (const r of buildReport(h!.db, h!.clock.nowMs()).rules) expect(r.calls).toBe(0);
  });

  describe("D69 --once guards (breaker state across processes, health probe, tick budget)", () => {
    const answers = fakeLlm((role) =>
      role === "planner"
        ? { requests: [] }
        : role === "analyst"
          ? { calls: [{ rule: "LP_HOLD_1H", p_bps: 8000 }, { rule: "NO_CRASH_1H", p_bps: 9000 }], claims: [{ feature: "reserve_usd", text: "Reserve is $48.3k.", asserted_value: pool().reserveUsd, comparator: "eq", tolerance: "0" }, { feature: "mint_authority", text: "Mint authority is revoked.", asserted_value: "no", comparator: "eq", tolerance: "0" }], summary: "Steady pool." }
          : { verdicts: [{ rule: "LP_HOLD_1H", veto: false, reason: "ok" }, { rule: "NO_CRASH_1H", veto: false, reason: "ok" }] },
    );
    /** A provider that is down: every request hangs for its full timeout, then fails. */
    function endpoint(down: Set<string>, sent: string[], upDelayMs = 0, primary = "down/model"): LlmFetch {
      return async (url, init) => {
        const body = JSON.parse(init.body) as { model: string; max_tokens: number };
        sent.push(body.model);
        if (down.has(body.model)) {
          const probe = body.model === primary ? LLM_PRIMARY_HEALTH_TIMEOUT_MS : LLM_HEALTH_TIMEOUT_MS;
          h!.clock.advance(body.max_tokens === 16 ? probe : LLM_TIMEOUT_MS);
          throw new Error("simulated timeout");
        }
        h!.clock.advance(upDelayMs);
        return answers.fetch(url, init);
      };
    }
    const world = (): World => ({ pool: pool(), ohlcvStatus: 200, crashLow: null, lpPages: [] });
    const freshProcess = (f: LlmFetch, sdb: ShadowDb, models: string[]): LlmClient => {
      const [model, ...fallbacks] = models as [string, ...string[]];
      return new LlmClient({ baseUrl: "https://llm.invalid/v1", model, fallbacks, timeoutMs: LLM_TIMEOUT_MS }, "fake-llm-key-000000", f, h!.clock, (x) => sdb.logLlm(h!.clock.nowMs(), x));
    };

    it("a down primary: tick 1 pays its 20 s probe twice (one retry); ticks 2 and 3 skip it without a request or a wait; after the cooldown one half-open probe", async () => {
      const { rt, sdb } = setup(world());
      const dir = mkdtempSync(join(tmpdir(), "tailcall-state-"));
      const breakerFile = join(dir, "llm-breakers.json");
      const sent: string[] = [];
      const f = endpoint(new Set(["down/model"]), sent);
      const tick = async () => {
        sent.length = 0;
        const llm = freshProcess(f, sdb, ["down/model", "up/model"]);
        const t = h!.clock.nowMs();
        const s = await shadowTick({ rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once", seeded: seededRng, onceGuards: { breakerFile } }, cfg);
        return { s, waitedMs: h!.clock.nowMs() - t, toDown: sent.filter((m) => m === "down/model").length, saved: (JSON.parse(readFileSync(breakerFile, "utf8")) as { breakers: { model: string; state: string; open_until_ms: number | null }[] }).breakers };
      };
      try {
        const t1 = await tick();
        expect(t1.toDown).toBe(LLM_PRIMARY_HEALTH_ATTEMPTS);
        expect(t1.waitedMs).toBe(LLM_PRIMARY_HEALTH_ATTEMPTS * LLM_PRIMARY_HEALTH_TIMEOUT_MS);
        expect(t1.s.health?.map((x) => x.attempts)).toEqual([2, 1]);
        expect(t1.s.health?.map((x) => [x.model, x.status])).toEqual([["down/model", "failed"], ["up/model", "ok"]]);
        expect(t1.s).toMatchObject({ analysed: 1, calls: 2, errors: 0 });
        expect(h!.db.prepare(`SELECT DISTINCT model FROM shadow_calls`).all()).toEqual([{ model: "up/model" }]);
        const openUntil = t1.saved.find((b) => b.model === "down/model")?.open_until_ms ?? 0;
        expect(t1.saved).toEqual([{ model: "down/model", failures: LLM_BREAKER_THRESHOLD, state: "open", open_until_ms: openUntil }, { model: "up/model", failures: 0, state: "closed", open_until_ms: null }]);
        // The file holds model ids and counts only.
        expect(readFileSync(breakerFile, "utf8")).not.toContain("fake-llm-key");

        for (const n of [2, 3]) {
          h!.clock.advance(3 * 60_000);
          const t = await tick();
          expect(t.toDown, `tick ${n}`).toBe(0);
          expect(t.waitedMs, `tick ${n}`).toBe(0);
          expect(t.s.health?.map((x) => [x.model, x.status])).toEqual([["down/model", "skipped"], ["up/model", "ok"]]);
          expect(t.saved.find((b) => b.model === "down/model")?.open_until_ms).toBe(openUntil);
        }

        h!.clock.advance(openUntil - h!.clock.nowMs());
        const t4 = await tick();
        expect(t4.toDown).toBe(LLM_PRIMARY_HEALTH_ATTEMPTS);
        expect(t4.s.health?.[0]?.status).toBe("failed");
        expect(t4.saved.find((b) => b.model === "down/model")?.open_until_ms).toBe(openUntil + LLM_PRIMARY_HEALTH_ATTEMPTS * LLM_PRIMARY_HEALTH_TIMEOUT_MS + LLM_BREAKER_COOLDOWN_MS); // re-opened when both probe attempts failed
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("every model down: the tick abstains fast, with no scouting and no credits", async () => {
      const { rt, sdb } = setup(world());
      const dir = mkdtempSync(join(tmpdir(), "tailcall-state-"));
      try {
        const sent: string[] = [];
        const llm = freshProcess(endpoint(new Set(["a/1", "b/2"]), sent, 0, "a/1"), sdb, ["a/1", "b/2"]);
        const s = await shadowTick({ rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once", seeded: seededRng, onceGuards: { breakerFile: join(dir, "b.json") } }, cfg);
        expect(s).toMatchObject({ listed: 0, analysed: 0, calls: 0, errors: 0, creditsThisTick: 0 });
        expect(sent).toEqual(["a/1", "a/1", "b/2"]);
        expect(h!.db.prepare(`SELECT reason FROM abstentions WHERE stage = 'llm'`).all()).toEqual([{ reason: "no model passed the health probe" }]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("the 4-minute budget: once spent, no new candidate starts", async () => {
      const { rt, sdb } = setup(world());
      const dir = mkdtempSync(join(tmpdir(), "tailcall-state-"));
      try {
        // The only model answers its health probe after 4 minutes.
        const llm = freshProcess(endpoint(new Set(), [], ONCE_TICK_BUDGET_MS), sdb, ["slow/model"]);
        const s = await shadowTick({ rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once", seeded: seededRng, onceGuards: { breakerFile: join(dir, "b.json") } }, cfg);
        expect(s).toMatchObject({ prefiltered: 1, analysed: 0, calls: 0, budgetStopped: true });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("the daemon is unchanged: no health probe, no breaker file", async () => {
      const { rt, sdb, llm } = setup(world());
      const s = await shadowTick({ rt, sdb, llm, clock: h!.clock, log: quiet, mode: "daemon", seeded: seededRng }, cfg);
      expect(s.health).toBeUndefined();
      expect(h!.db.prepare(`SELECT COUNT(*) AS n FROM llm_log WHERE purpose = 'health'`).get()).toEqual({ n: 0 });
    });
  });

  describe("D70/D71 raw p, scout funnel and the data report", () => {
    it("logs raw p and B1 per call and in the ledger; the funnel counts a pool failing only the reserve floor", async () => {
      const world: World = { pool: pool(), ohlcvStatus: 200, crashLow: 0.0001, lpPages: [[{ kind: "remove", usd: "100", dt: 600 }, { kind: "add", usd: "900", dt: 300 }]] };
      const { rt, sdb, llm, t } = setup(world);
      const deps = { rt, sdb, llm, clock: h!.clock, log: quiet, mode: "once" as const, seeded: seededRng };
      await shadowTick(deps, cfg);
      expect(h!.db.prepare(`SELECT rule_id, p_bps, raw_p_bps, b1_bps FROM shadow_calls ORDER BY rule_id`).all()).toEqual([
        { rule_id: 1, p_bps: 8000, raw_p_bps: 8000, b1_bps: 5000 },
        { rule_id: 2, p_bps: 9000, raw_p_bps: 9000, b1_bps: 5000 },
      ]);
      const ledger = buildSpreadLedger(h!.db, h!.clock.nowMs()).calls as { raw_p_bps: number; b1_bps: number; p_bps: number; model: string }[];
      expect(ledger.map((c) => [c.raw_p_bps, c.b1_bps, c.p_bps, c.model]).sort()).toEqual([[8000, 5000, 8000, "test-model"], [9000, 5000, 9000, "test-model"]]);
      const f1 = Object.fromEntries((h!.db.prepare(`SELECT key, n FROM funnel`).all() as { key: string; n: number }[]).map((r) => [r.key, r.n]));
      expect(f1).toMatchObject({ listed: 1, due: 1, checked: 1, prefilter_pass: 1, cap_dropped: 0 });

      // After both resolve, B1 for the next LP_HOLD call is that rule's YES share (1 of 1, clamped).
      const calls = h!.db.prepare(`SELECT t0, horizon_ts FROM shadow_calls`).all() as { t0: number; horizon_ts: number }[];
      t.t0 = calls[0]?.t0;
      h!.clock.advance(((calls[0]?.horizon_ts ?? 0) + 600) * 1000 - h!.clock.nowMs());
      // The pool now holds a reserve between 5,000 and 10,000: it fails only the reserve floor.
      world.pool = { ...world.pool, reserveUsd: "7000" };
      await shadowTick(deps, cfg);
      // LP_HOLD resolved YES (1 of 1 → 9900 after the clamp); NO_CRASH resolved NO (0 of 1 → 100).
      expect(sdb.b1Bps(1, "shadow")).toBe(9900);
      expect(sdb.b1Bps(2, "shadow")).toBe(100);
      const f2 = h!.db.prepare(`SELECT key, SUM(n) AS n FROM funnel WHERE key LIKE 'only:%' OR key LIKE 'pass_if:%' OR key LIKE 'fail:%' GROUP BY key ORDER BY key`).all();
      expect(f2).toEqual([{ key: "fail:reserve", n: 1 }, { key: "only:reserve", n: 1 }, { key: "pass_if:reserve>=5000", n: 1 }]);

      const r = buildDataReport({ shadow: h!.db, probe: null }, h!.clock.nowMs());
      const s0 = r.sections[0]!;
      expect(s0.source).toBe("shadow");
      expect(s0.base_rates.find((b) => b.rule === "LP_HOLD_1H")).toMatchObject({ resolved: 1, yes: 1, base_rate_yes: 1, void_rate: 0, wilson95: { lo: 0.2065, hi: 1 } });
      // Calls per model (D79): every call in this test came from the one fake model.
      expect(s0.calls_per_model.map((m) => [m.rule, m.calls, m.resolved])).toEqual(expect.arrayContaining([["LP_HOLD_1H", 1, 1], ["NO_CRASH_1H", 1, 1]]));
      expect(new Set(s0.calls_per_model.map((m) => m.model)).size).toBe(1);
      expect(dataReportMarkdown(r)).toContain("### 3. Calls per model");
      expect(s0.calibration.find((c) => c.rule === "LP_HOLD_1H")?.buckets).toEqual([{ bucket: "8000-8999", n: 1, yes: 1, mean_raw_p_bps: 8000, observed_yes: 1, wilson95: { lo: 0.2065, hi: 1 } }]);
      // Grid outcomes: LP removed USD 100 (< every cap: YES at all); NO_CRASH low at 24% of P0 (NO at every floor).
      expect(h!.db.prepare(`SELECT rule_id, grid_outcomes FROM shadow_calls WHERE status = 'RESOLVED' ORDER BY rule_id`).all()).toEqual([
        { rule_id: 1, grid_outcomes: JSON.stringify({ 500: 1, 1000: 1, 2500: 1, 5000: 1 }) },
        { rule_id: 2, grid_outcomes: JSON.stringify({ 50: 0, 60: 0, 70: 0, 80: 0, 90: 0 }) },
      ]);
      const lpGrid = s0.threshold_grid.find((g) => g.rule === "LP_HOLD_1H")!;
      expect(lpGrid).toMatchObject({ n: 1, current: 5000 });
      expect(lpGrid.values.map((v) => v.base_rate_yes)).toEqual([1, 1, 1, 1]);
      // Hours of synthetic data only: too little active time for any projection.
      expect(s0.projection.every((p) => p.sealed_resolved_by_cutoff === null && p.below_target === null)).toBe(true);
      // Aggregates only: no pool address, token address or market value leaves the database.
      const out = JSON.stringify(r) + dataReportMarkdown(r);
      for (const banned of [world.pool.pool, world.pool.baseToken, "48300", "7000.0"]) expect(out).not.toContain(banned);
    });

    it("projection: 7 active hours at 6 candidates and 3 LP calls per hour; sealed volume capped at the Actions cadence", () => {
      const { sdb } = setup({ pool: pool(), ohlcvStatus: 200, crashLow: null, lpPages: [] });
      const db = h!.db;
      // Clock start now; then 7 h of 5-min ticks, 0.5 candidates per tick (6 per hour).
      sdb.startClock(h!.clock.nowMs(), 0);
      const t0 = h!.clock.nowMs();
      for (let i = 0; i < 84; i++) db.prepare(`INSERT INTO tick_log (tick, started_ms, ended_ms, order_seed, analysed, calls) VALUES (?, ?, ?, 0, ?, 0)`).run(i + 1, t0 + i * 300_000, t0 + i * 300_000 + 1000, i % 2);
      // 21 LP_HOLD calls (3 per hour), all open; no NO_CRASH calls.
      for (let i = 0; i < 21; i++) sdb.insertCall({ pool: `P${i}`, dex: "d", ruleId: 1, decidedAt: Math.floor(t0 / 1000) + i * 1200, t0: 0, horizonTs: 0, pBps: 7000, pRuns: [7000], spreadBps: 0, gateBits: 0, cardId: 0 });
      const now = t0 + 84 * 300_000;
      const sec = buildSourceSection(db, "shadow", now, now + 100 * 3_600_000);
      expect(sec.volume.active_hours).toBe(7);
      expect(sec.volume.analysed_per_active_hour).toBe(6);
      const lp = sec.projection.find((p) => p.rule === "LP_HOLD_1H")!;
      // Shadow: 21 open + 3/h over (100 h - 75 min) of decisions = 21 + 296.25 → 317.
      expect(lp.shadow_resolved_by_cutoff).toBe(317);
      // Sealed: min(6, 13.85) candidates/h × 0.5 LP calls per candidate × hours from max(now, first seal).
      const sealHours = (now + 100 * 3_600_000 - 75 * 60_000 - Math.max(now, ASSUMED_FIRST_SEAL_MS)) / 3_600_000;
      expect(lp.sealed_resolved_by_cutoff).toBe(Math.floor(6 * 0.5 * Math.max(0, sealHours)));
      expect(sec.projection.find((p) => p.rule === "NO_CRASH_1H")).toMatchObject({ sealed_resolved_by_cutoff: 0, below_target: true });
    });

    it("threshold selection (refined): probe band 30–70% n ≥ 30, full-shadow cross-check 15–85% with n ≥ 10, else probe rate closest to 50%", () => {
      const src = (n: number, rates: Record<number, number>) => ({ n, rate: (v: number) => (n ? (rates[v] ?? null) : null) });
      const LP = [500, 1000, 2500, 5000];
      const NC = [50, 60, 70, 80, 90];
      // LP current 5000 at 95%: 2500 (65%) and 1000 (40%) are in the probe band; 2500 is nearer. Shadow n < 10: no cross-check.
      const lpProbe = src(40, { 500: 0.2, 1000: 0.4, 2500: 0.65, 5000: 0.95 });
      expect(selectThreshold("LP_HOLD_1H", LP, 5000, true, lpProbe, src(9, { 2500: 0.99 }))).toMatchObject({ value: 2500, path: "probe_band", changes_rule: true });
      // Shadow n ≥ 10 and 90% at 2500 (> 85%): one step toward 50% lowers the YES rate, i.e. a lower cap (1000, 70%): holds.
      expect(selectThreshold("LP_HOLD_1H", LP, 5000, true, lpProbe, src(12, { 500: 0.4, 1000: 0.7, 2500: 0.9, 5000: 1 }))).toMatchObject({ value: 1000, path: "probe_band+cross_check" });
      // NO_CRASH current 50 at 90%; probe band gives 70 (55%). Shadow 10% at 70 (< 15%): raise YES, i.e. a lower floor (60, 30%): holds.
      const ncProbe = src(30, { 50: 0.9, 60: 0.75, 70: 0.55, 80: 0.35, 90: 0.1 });
      expect(selectThreshold("NO_CRASH_1H", NC, 50, false, ncProbe, src(10, { 50: 0.5, 60: 0.3, 70: 0.1 }))).toMatchObject({ value: 60, path: "probe_band+cross_check" });
      // The current value qualifies in both sources: no change.
      expect(selectThreshold("NO_CRASH_1H", NC, 50, false, src(30, { 50: 0.6, 60: 0.5 }), src(10, { 50: 0.8 }))).toMatchObject({ value: 50, changes_rule: false });
      // Probe n < 30: fallback to the probe rate closest to 50% (1000 at 40% beats 2500 at 65%).
      expect(selectThreshold("LP_HOLD_1H", LP, 5000, true, src(29, { 500: 0.2, 1000: 0.4, 2500: 0.65, 5000: 0.95 }), src(0, {}))).toMatchObject({ value: 1000, path: "fallback" });
      // Nothing in 30–70% with n ≥ 30: fallback; tie (0.25 and 0.75 equally far from 50%) goes to the value nearer the current one.
      expect(selectThreshold("NO_CRASH_1H", NC, 50, false, src(50, { 50: 0.95, 60: 0.75, 70: 0.25, 80: 0.1, 90: 0.05 }), src(0, {}))).toMatchObject({ value: 60, path: "fallback" });
      // Cross-check runs off the grid: fallback to the probe.
      expect(selectThreshold("LP_HOLD_1H", LP, 5000, true, src(40, { 500: 0.5, 1000: 0.6, 2500: 0.8, 5000: 0.95 }), src(20, { 500: 0.95, 1000: 0.97 }))).toMatchObject({ value: 500, path: "fallback" });
      expect(selectThreshold("LP_HOLD_1H", LP, 5000, true, src(0, {}), src(0, {}))).toBeNull();
    });

    it("Wilson 95% intervals match reference values", () => {
      expect(wilson(0, 0)).toBeNull();
      expect(wilson(5, 10)).toEqual({ lo: 0.2366, hi: 0.7634 });
      expect(wilson(0, 10)).toEqual({ lo: 0, hi: 0.2775 });
      expect(wilson(3, 3)).toEqual({ lo: 0.4385, hi: 1 });
      expect(wilson(30, 30)).toEqual({ lo: 0.8865, hi: 1 });
    });
  });
});
