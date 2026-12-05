// One shadow tick: heartbeat → purge (24 h) → /key if stale → resolve due calls → scout → run the
// agent on each candidate → record cards, shadow calls and abstentions. No chain writes exist in
// this mode. A failing candidate is logged and skipped; the scheduler never blocks on it.
import { RULES } from "@tailcall/core";
import { PAYLOAD_MAX_AGE_MS, purgeDerived, refreshKeyStatus, type Clock, type Rng, type Runtime } from "@tailcall/data";
import { runPipeline, type JsonMode, type LlmClient, type RuleName } from "@tailcall/agent";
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
}

export async function shadowTick(d: TickDeps, cfg: TickConfig, signal?: AbortSignal): Promise<TickSummary> {
  const { rt, sdb, clock, log } = d;
  const now = (): number => clock.nowMs();
  const startedMs = now();
  sdb.setMetaOnce("started_at_ms", String(startedMs));
  const tick = sdb.heartbeat(startedMs, `${d.probe ? "probe" : "shadow"}-${d.mode}`);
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
  try {
    const s = await scout({ client: rt.client, store: rt.store, sdb, nowMs: now, rng: d.seeded(orderSeed) }, cfg.scout, cfg.maxCandidates, signal);
    listed = s.listed;
    prefiltered = s.prefiltered;
    for (const c of s.candidates) {
      if (signal?.aborted) break;
      try {
        const r = await runPipeline(c, {
          evidence: { client: rt.client, store: rt.store },
          llm: d.llm,
          llmMode: cfg.llmMode,
          clock,
          rules: cfg.rules,
          mode: cfg.probe ? "probe" : "shadow",
          ...(cfg.probe ? { forecaster: "constant" as const } : {}),
          dataLabel: "LIVE COINGECKO DATA",
          headroom: () => rt.credits.headroom(),
          hasOpenCall: (pool, rule) => sdb.hasOpenCall(pool, RULES[rule]),
          lpDexListed: () => null,
          ...(cfg.analystRuns !== undefined ? { analystRuns: cfg.analystRuns } : {}),
          ...(signal ? { signal } : {}),
        });
        analysed++;
        const cardId = sdb.insertCard(r.card, now());
        if (r.firstPassGrounded !== null) sdb.countGrounding(r.firstPassGrounded, r.rounds[0]);
        for (const a of r.abstentions) sdb.abstain(now(), a.stage, a.reason);
        for (const call of r.calls) {
          if (sdb.insertCall({ pool: c.pool, dex: c.dex, ruleId: call.ruleId, decidedAt: Math.floor(call.decidedAtMs / 1000), t0: call.t0, horizonTs: call.horizonTs, pBps: call.pBps, pRuns: call.pRuns, spreadBps: call.spreadBps, gateBits: call.gates.passed, cardId, source: cfg.probe ? "probe" : "shadow", model: call.model, modelIdHash: call.modelIdHash })) calls++;
        }
        // Failed analyst runs: counted here and kept in llm_log (purged at 24 h); never on the card.
        log.info({ status: r.card.status, calls: r.calls.length, llmCalls: r.llmCalls, failedRuns: r.failedRuns.length }, "candidate analysed");
      } catch (e) {
        if (signal?.aborted) break;
        errors++;
        const name = e instanceof Error ? e.name : "error";
        sdb.abstain(now(), "error", name);
        log.warn({ err: name }, "candidate failed; skipped");
        if (name === "BudgetExceededError" || name === "CreditHeadroomError" || name === "CircuitOpenError") break;
      }
    }
  } catch (e) {
    if (!signal?.aborted) {
      errors++;
      log.warn({ err: e instanceof Error ? e.name : "error" }, "scout failed");
    }
  }
  sdb.touchHeartbeat(now());
  sdb.logTick({ tick, startedMs, endedMs: now(), orderSeed, analysed, calls });
  return { tick, purged: { files: files.filesDeleted, cards: derived.cards, llm: derived.llm }, resolve, listed, prefiltered, analysed, calls, creditsThisTick: rt.client.creditsThisCycle, errors };
}
