// One shadow tick: heartbeat → purge (24 h) → /key if stale → resolve due calls → scout → run the
// agent on each candidate → record cards, shadow calls and abstentions. No chain writes exist in
// this mode. A failing candidate is logged and skipped; the scheduler never blocks on it.
import { RULES } from "@tailcall/core";
import { existsSync, readFileSync } from "node:fs";
import { PAYLOAD_MAX_AGE_MS, purgeDerived, refreshKeyStatus, writeFileAtomic, type Clock, type Rng, type Runtime } from "@tailcall/data";
import { runPipeline, type BreakerRecord, type CallDecision, type HealthResult, type JsonMode, type LlmClient, type RuleName } from "@tailcall/agent";
import type { Logger } from "pino";
import { resolveDue, type ResolveStats } from "./resolver.js";
import { orderSeedOf, scout, type ScoutConfig } from "./scout.js";
import type { ShadowDb } from "./shadowDb.js";

export interface TickConfig {
  readonly maxCandidates: number;
  readonly cycleCredits: number;
  readonly resolveLimit: number;
  readonly rules: readonly RuleName[];
  readonly scout: ScoutConfig;
  readonly llmMode: JsonMode;
  /** Parallel analyst runs per round (ENSEMBLE_RUNS, default 1; D60). */
  readonly analystRuns?: number;
  /** Probe mode (D67): constant forecaster, calls tagged source = 'probe'. */
  readonly probe?: boolean;
  /** CALIBRATION_K in 1e-4 units (D70); default 10000 = off. */
  readonly calibrationKE4?: number;
}

export interface TickDeps {
  readonly rt: Runtime;
  readonly sdb: ShadowDb;
  readonly llm: LlmClient | null;
  readonly clock: Clock;
  readonly log: Logger;
  readonly mode: "once" | "daemon";
  /** Probe mode: the heartbeat says probe-<mode>. */
  readonly probe?: boolean;
  /** Builds the RNG for the candidate order from the tick's seed (default: seededRng). */
  readonly seeded: (seed: number) => Rng;
  /**
   * One tick per process (--once, the M4 Actions shape; D69). Unset for the daemon, whose breakers
   * live in memory. Restores the LLM breakers from `breakerFile` (written to the tick-state branch
   * in M4), probes every model for 8 s before scouting and abstains fast when none answers, starts
   * no new candidate once `tickBudgetMs` has passed, and saves the breakers at the end.
   */
  readonly onceGuards?: { readonly breakerFile: string; readonly tickBudgetMs?: number };
  /**
   * Live mode (M4, D78): every call the pipeline makes is handed to the live engine, which seals
   * and commits it at once; open sealed calls also block a second call on the same pool and rule.
   * An InvariantError from it ends the tick (the --once exit is non-zero).
   */
  readonly live?: {
    hasOpen(pool: string, ruleId: number): boolean;
    /** B1 from the chain (D81), replacing the scratch table's. */
    b1Bps(ruleId: number): number;
    /** grounding: the card's first-pass and final grounding (C2), kept with the call (D83). */
    admit(pool: string, dex: string | null, call: CallDecision, grounding: { firstPass: boolean | null; final: boolean | null }, signal?: AbortSignal): Promise<void>;
  };
}

/** Per-tick wall-clock budget of a --once tick: no new candidate starts after it (D69). */
export const ONCE_TICK_BUDGET_MS = 4 * 60_000;

interface BreakerFile {
  readonly v: 1;
  readonly saved_at_ms: number;
  readonly breakers: readonly BreakerRecord[];
}

function loadBreakers(path: string): BreakerRecord[] {
  if (!existsSync(path)) return [];
  const j = JSON.parse(readFileSync(path, "utf8")) as Partial<BreakerFile>;
  if (j.v !== 1 || !Array.isArray(j.breakers)) throw new Error("breaker file has an unknown shape");
  return j.breakers.filter(
    (b): b is BreakerRecord =>
      typeof b?.model === "string" && Number.isInteger(b.failures) && ["closed", "open", "half_open"].includes(b.state) && (b.open_until_ms === null || Number.isFinite(b.open_until_ms)),
  );
}

function saveBreakers(path: string, nowMs: number, breakers: readonly BreakerRecord[]): void {
  const f: BreakerFile = { v: 1, saved_at_ms: nowMs, breakers };
  writeFileAtomic(path, new TextEncoder().encode(`${JSON.stringify(f, null, 2)}\n`));
}

export interface TickSummary {
  readonly tick: number;
  readonly purged: { files: number; cards: number; llm: number };
  readonly resolve: ResolveStats;
  readonly listed: number;
  readonly prefiltered: number;
  readonly analysed: number;
  readonly calls: number;
  readonly creditsThisTick: number;
  readonly errors: number;
  /** --once only (D69): the start-of-tick health probe, and whether the budget stopped the tick. */
  readonly health?: readonly HealthResult[];
  readonly budgetStopped?: boolean;
}

export async function shadowTick(d: TickDeps, cfg: TickConfig, signal?: AbortSignal): Promise<TickSummary> {
  const { rt, sdb, clock, log } = d;
  const now = (): number => clock.nowMs();
  const startedMs = now();
  sdb.setMetaOnce("started_at_ms", String(startedMs));
  const tick = sdb.heartbeat(startedMs, `${d.live ? "live" : d.probe ? "probe" : "shadow"}-${d.mode}`);
  const orderSeed = orderSeedOf(startedMs);

  const files = rt.store.purge();
  const derived = purgeDerived(rt.db, now(), PAYLOAD_MAX_AGE_MS);
  rt.client.startCycle(cfg.cycleCredits);
  let errors = 0;

  if (rt.credits.keyStatusStale()) {
    try {
      await refreshKeyStatus(rt, signal);
    } catch (e) {
      errors++;
      log.warn({ err: e instanceof Error ? e.name : "error" }, "key status refresh failed; headroom guard stays closed if unknown");
    }
  }

  let resolve: ResolveStats = { resolved: 0, unresolvable: 0, retried: 0 };
  try {
    resolve = await resolveDue({ client: rt.client, store: rt.store, sdb, nowMs: now }, cfg.resolveLimit, signal);
  } catch (e) {
    errors++;
    log.warn({ err: e instanceof Error ? e.name : "error" }, "resolution pass stopped early");
  }

  let listed = 0;
  let prefiltered = 0;
  let analysed = 0;
  let calls = 0;
  let health: HealthResult[] | undefined;
  let budgetStopped = false;
  const guards = d.onceGuards;
  const useLlm = d.llm !== null && !cfg.probe;
  if (guards && useLlm && d.llm) {
    try {
      d.llm.restoreBreakers(loadBreakers(guards.breakerFile));
    } catch (e) {
      // Unreadable state: start with closed breakers (the health probe below re-learns them).
      log.warn({ err: e instanceof Error ? e.message : "error" }, "breaker state unreadable; starting closed");
    }
    health = await d.llm.healthProbe(signal);
    log.info({ health: health.map((x) => ({ model: x.model, status: x.status, latencyMs: x.latencyMs, attempts: x.attempts })) }, "llm health probe");
  }
  const allDown = health !== undefined && !health.some((x) => x.status === "ok");
  if (allDown) {
    // Abstain fast: no scouting, no candidate, no credits. Resolution above still ran.
    sdb.abstain(now(), "llm", "no model passed the health probe");
    log.warn("no LLM model is healthy; tick abstains");
  }
  try {
    if (allDown) throw new SkipScout();
    const s = await scout({ client: rt.client, store: rt.store, sdb, nowMs: now, rng: d.seeded(orderSeed) }, cfg.scout, cfg.maxCandidates, signal);
    listed = s.listed;
    prefiltered = s.prefiltered;
    sdb.logFunnel(tick, now(), s.funnel);
    for (const c of s.candidates) {
      if (signal?.aborted) break;
      if (guards && now() - startedMs >= (guards.tickBudgetMs ?? ONCE_TICK_BUDGET_MS)) {
        budgetStopped = true;
        log.warn({ elapsedMs: now() - startedMs }, "tick budget spent; no new candidate starts");
        break;
      }
      try {
        const r = await runPipeline(c, {
          evidence: { client: rt.client, store: rt.store },
          llm: d.llm,
          llmMode: cfg.llmMode,
          clock,
          rules: cfg.rules,
          mode: d.live ? "live" : cfg.probe ? "probe" : "shadow",
          ...(cfg.probe ? { forecaster: "constant" as const } : {}),
          dataLabel: "LIVE COINGECKO DATA",
          headroom: () => rt.credits.headroom(),
          hasOpenCall: (pool, rule) => sdb.hasOpenCall(pool, RULES[rule]) || (d.live?.hasOpen(pool, RULES[rule]) ?? false),
          lpDexListed: () => null,
          ...(cfg.analystRuns !== undefined ? { analystRuns: cfg.analystRuns } : {}),
          ...(cfg.calibrationKE4 !== undefined ? { calibrationKE4: cfg.calibrationKE4 } : {}),
          b1Bps: (rule) => (d.live ? d.live.b1Bps(RULES[rule]) : sdb.b1Bps(RULES[rule], cfg.probe ? "probe" : "shadow")),
          ...(signal ? { signal } : {}),
        });
        analysed++;
        const cardId = sdb.insertCard(r.card, now());
        if (r.firstPassGrounded !== null) sdb.countGrounding(r.firstPassGrounded, r.rounds[0]);
        for (const a of r.abstentions) sdb.abstain(now(), a.stage, a.reason);
        // Per-rule filter counts (aggregates only): grounding-failure and skeptic-veto rates (D75).
        for (const t of r.ruleTally ?? []) sdb.countRule(tick, now(), t.rule, t.outcome, t.skepticReviewed);
        for (const call of r.calls) {
          if (d.live) await d.live.admit(c.pool, c.dex, call, { firstPass: r.firstPassGrounded, final: r.card.grounding.final }, signal);
          if (sdb.insertCall({ pool: c.pool, dex: c.dex, ruleId: call.ruleId, decidedAt: Math.floor(call.decidedAtMs / 1000), t0: call.t0, horizonTs: call.horizonTs, pBps: call.pBps, pRuns: call.pRuns, spreadBps: call.spreadBps, gateBits: call.gates.passed, cardId, source: d.live ? "live" : cfg.probe ? "probe" : "shadow", model: call.model, modelIdHash: call.modelIdHash, rawPBps: call.rawPBps, b1Bps: call.b1Bps })) calls++;
        }
        // Failed analyst runs: counted here and kept in llm_log (purged at 24 h); never on the card.
        log.info({ status: r.card.status, calls: r.calls.length, llmCalls: r.llmCalls, failedRuns: r.failedRuns.length }, "candidate analysed");
        // Which model answered each call (D79). Never p, raw p or B1 here: job logs are public on
        // Actions and p is secret until the reveal; those go to shadow_calls and the encrypted
        // live record, and into the public ledger record after the reveal.
        for (const call of r.calls) log.info({ rule: call.rule, model: call.model }, "call made");
      } catch (e) {
        if (signal?.aborted) break;
        if (e instanceof Error && e.name === "InvariantError") throw e;
        errors++;
        const name = e instanceof Error ? e.name : "error";
        sdb.abstain(now(), "error", name);
        log.warn({ err: name }, "candidate failed; skipped");
        if (name === "BudgetExceededError" || name === "CreditHeadroomError" || name === "CircuitOpenError") break;
      }
    }
  } catch (e) {
    if (e instanceof Error && e.name === "InvariantError") throw e;
    if (!(e instanceof SkipScout) && !signal?.aborted) {
      errors++;
      log.warn({ err: e instanceof Error ? e.name : "error" }, "scout failed");
    }
  }
  if (guards && useLlm && d.llm) {
    try {
      saveBreakers(guards.breakerFile, now(), d.llm.breakerRecords());
    } catch (e) {
      errors++;
      log.warn({ err: e instanceof Error ? e.name : "error" }, "breaker state not saved");
    }
  }
  sdb.touchHeartbeat(now());
  sdb.logTick({ tick, startedMs, endedMs: now(), orderSeed, analysed, calls });
  return {
    tick,
    purged: { files: files.filesDeleted, cards: derived.cards, llm: derived.llm },
    resolve,
    listed,
    prefiltered,
    analysed,
    calls,
    creditsThisTick: rt.client.creditsThisCycle,
    errors,
    ...(health ? { health, budgetStopped } : guards ? { budgetStopped } : {}),
  };
}

class SkipScout extends Error {}
