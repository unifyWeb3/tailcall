// Agent pipeline on SYNTHETIC recorded evidence with a scripted model.
import { afterEach, describe, expect, it } from "vitest";
import { ALL_GATES_MASK, GATES, sha256Hex, utf8 } from "@tailcall/core";
import type { ProviderRequest } from "@tailcall/data";
import { harness, seedKeyStatus, type Harness } from "../../data/test/helpers.js";
import { LlmClient, modelDescriptor, poolDetailBody, runPipeline, samplePools, SyntheticProvider, type AnalystOutput, type PipelineDeps, type SyntheticPool } from "../src/index.js";
import { fakeLlm, type Reply, type Role, type Seen } from "./fakeLlm.js";

let h: Harness | undefined;
afterEach(() => h?.cleanup());
/** Ends the current harness inside a test that builds several (a call, so TS does not narrow h). */
function reset(): void {
  h?.cleanup();
  h = undefined;
}

const goodAnalyst = (p: SyntheticPool): AnalystOutput => ({
  calls: [
    { rule: "LP_HOLD_1H", p_bps: 8200 },
    { rule: "NO_CRASH_1H", p_bps: 9100 },
  ],
  claims: [
    { feature: "reserve_usd", text: "Reserve is about {{reserve_usd}}.", asserted_value: p.reserveUsd, comparator: "eq", tolerance: "0" },
    { feature: "gt_score", text: "The token score is {{gt_score}}.", asserted_value: String(p.gtScore), comparator: "eq", tolerance: "0" },
    { feature: "mint_authority", text: "Mint authority is revoked.", asserted_value: "no", comparator: "eq", tolerance: "0" },
  ],
  summary: "Liquidity near {{reserve_usd}} with steady two-sided flow; the pool is {{age_minutes}} old.",
});
const noVeto = { verdicts: [{ rule: "LP_HOLD_1H", veto: false, reason: "Evidence supports it." }, { rule: "NO_CRASH_1H", veto: false, reason: "Evidence supports it." }] };

function setup(
  pool: SyntheticPool,
  handler: (role: Role, n: number, seen: Seen) => Reply,
  opts: { overrides?: (req: ProviderRequest, n: number) => unknown; open?: boolean; llmDelayMs?: number; runs?: number; models?: readonly string[] } = {},
): { deps: PipelineDeps; seen: Seen[]; requests: ProviderRequest[] } {
  let provider: SyntheticProvider | undefined;
  let n = 0;
  h = harness((clock) => {
    const pools = new Map([[pool.pool, { ...pool, nowSec: Math.floor(clock.nowMs() / 1000) }]]);
    provider = new SyntheticProvider(clock, pools, (req) => opts.overrides?.(req, n++));
    return provider;
  });
  seedKeyStatus(h);
  const { fetch, seen } = fakeLlm((role, n, s) => {
    h?.clock.advance(opts.llmDelayMs ?? 0);
    return handler(role, n, s);
  });
  const [model = "test-model", ...fallbacks] = opts.models ?? [];
  const llm = new LlmClient({ baseUrl: "https://llm.invalid/v1", model, fallbacks, timeoutMs: 1000 }, "fake-llm-key-000000", fetch, h.clock);
  const hh = h;
  const deps: PipelineDeps = {
    evidence: { client: hh.client, store: hh.store },
    llm,
    llmMode: "json_schema",
    clock: hh.clock,
    rules: ["LP_HOLD_1H", "NO_CRASH_1H"],
    mode: "shadow",
    dataLabel: "SYNTHETIC FIXTURE",
    headroom: () => hh.credits.headroom(),
    hasOpenCall: () => opts.open ?? false,
    lpDexListed: () => null,
    ...(opts.runs !== undefined ? { analystRuns: opts.runs } : {}),
  };
  return { deps, seen, requests: provider?.requests ?? [] };
}

const P = (nowSec = 0): SyntheticPool => samplePools(nowSec)[0] as SyntheticPool;
const cand = (p: SyntheticPool) => ({ pool: p.pool, baseToken: p.baseToken, dex: p.dex, source: "new_pools" as const });

describe("pipeline (synthetic evidence, scripted model)", () => {
  it("happy path: grounded claims, no veto, both rules called with every shadow gate passed", async () => {
    const p = P();
    const { deps, requests } = setup(p, (role) => (role === "planner" ? { requests: [{ name: "top_holders", why: "concentration" }] } : role === "analyst" ? goodAnalyst(p) : noVeto));
    const r = await runPipeline(cand(p), deps);
    expect(r.card.status).toBe("call");
    expect(r.calls.map((c) => c.rule).sort()).toEqual(["LP_HOLD_1H", "NO_CRASH_1H"]);
    expect(r.firstPassGrounded).toBe(true);
    const nc = r.calls.find((c) => c.rule === "NO_CRASH_1H");
    // Shadow: the LP coverage gate does not run (list not frozen), so it is the only missing bit.
    expect(nc?.gates.ran).toBe(ALL_GATES_MASK & ~GATES.lpCoverageDex);
    expect(nc?.gates.passed).toBe(nc?.gates.ran);
    const lp = r.calls.find((c) => c.rule === "LP_HOLD_1H");
    expect(lp?.gates.ran).toBe(ALL_GATES_MASK & ~GATES.lpCoverageDex & ~GATES.referenceCandle);
    // t0 is ≥ 180 s after the decision and minute-aligned; horizon is 1 h.
    for (const c of r.calls) {
      expect(c.t0 % 60).toBe(0);
      expect(c.t0 * 1000 - c.decidedAtMs).toBeGreaterThanOrEqual(180_000);
      expect(c.horizonTs - c.t0).toBe(3600);
    }
    expect(r.card.narrative?.claims).toHaveLength(3);
    // D80: both calls seal the template ids of the three verified claims (reserve_usd 1,
    // gt_score 22, mint_authority 25), sorted.
    for (const c of r.calls) expect(c.claimIds).toEqual([1, 22, 25]);
    expect(r.card.attribution.map((a) => a.text)).toContain("Powered by CoinGecko");
    // Base (3) + one extra; the model answered instantly, so no refresh: every request is on the allowlist.
    expect(r.refreshed).toBe(false);
    expect(requests).toHaveLength(4);
    expect(new Set(requests.map((q) => q.endpoint)).size).toBe(4);
  });

  it("D84: a pasted pool (user_check) passes the source test in shadow but is never sealed in live", async () => {
    const p = P();
    const handler = (role: Role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto);
    const shadow = setup(p, handler);
    const r = await runPipeline({ ...cand(p), source: "user_check" }, shadow.deps);
    expect(r.card.status).toBe("call");
    reset();
    const live = setup(p, handler);
    const r2 = await runPipeline({ ...cand(p), source: "user_check" }, { ...live.deps, mode: "live" });
    expect(r2.calls).toHaveLength(0);
    expect(r2.card.status).toBe("abstain");
  });

  it("first pass ungrounded, regeneration grounded: call made, first-pass rate records the failure", async () => {
    const p = P();
    const { deps, seen } = setup(p, (role, n) => {
      if (role === "planner") return { requests: [] };
      // Round 1: all three runs ungrounded; round 2 grounded.
      if (role === "analyst") return n < 3 ? { ...goodAnalyst(p), summary: "Reserve is $99k and rising." } : goodAnalyst(p);
      return noVeto;
    }, { runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(r.firstPassGrounded).toBe(false);
    expect(r.card.status).toBe("call");
    const second = seen.filter((s) => s.role === "analyst")[3];
    expect(second?.user).toContain('the number "$99k"');
  });

  it("a summary that breaks the no-number rule gives the template wording, with the same p_bps and gates", async () => {
    const p = P();
    const run = async (summary: string) => {
      const { deps } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? { ...goodAnalyst(p), summary } : noVeto));
      const r = await runPipeline(cand(p), deps);
      reset();
      return r;
    };
    const good = await run("Liquidity near {{reserve_usd}} with steady two-sided flow.");
    const bad = await run("Liquidity is strong across every venue.");
    expect(good.card.narrative?.wording).toBe("model");
    expect(good.card.narrative?.summary).toContain("$");
    expect(bad.card.narrative?.wording).toBe("template");
    expect(bad.card.narrative?.summary).toBe("Forecast drawn from these verified features: reserve_usd, gt_score, mint_authority.");
    expect(bad.card.narrative?.claims.map((c) => c.value)).toEqual(good.card.narrative?.claims.map((c) => c.value));
    expect(bad.card.status).toBe(good.card.status);
    expect(bad.calls.map((c) => [c.rule, c.pBps, c.gates.ran, c.gates.passed])).toEqual(good.calls.map((c) => [c.rule, c.pBps, c.gates.ran, c.gates.passed]));
  });

  it("still ungrounded after one regeneration: evidence-only card, no narrative, no call", async () => {
    const p = P();
    const bad = { ...goodAnalyst(p), claims: [{ ...goodAnalyst(p).claims[0]!, asserted_value: "50000" }, goodAnalyst(p).claims[1]!] };
    const { deps, seen } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? bad : noVeto), { runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(r.card.status).toBe("evidence_only");
    expect(r.card.narrative).toBeNull();
    expect(r.calls).toHaveLength(0);
    expect(seen.filter((s) => s.role === "analyst")).toHaveLength(6);
    expect(seen.some((s) => s.role === "skeptic")).toBe(false);
    expect(r.card.features.length).toBeGreaterThan(10);
    // D75 tally: both open rules count as grounding failures, never reviewed by the skeptic.
    expect(r.ruleTally).toEqual([
      { rule: "LP_HOLD_1H", outcome: "grounding_fail", skepticReviewed: false },
      { rule: "NO_CRASH_1H", outcome: "grounding_fail", skepticReviewed: false },
    ]);
  });

  // D57: only verifier-passing runs count. The failing run carries a wrong asserted value (so it
  // fails verification) and a marker word in its claim and summary.
  const passing = (p: SyntheticPool, lp: number, nc: number, tag: string): AnalystOutput => ({
    ...goodAnalyst(p),
    calls: [{ rule: "LP_HOLD_1H", p_bps: lp }, { rule: "NO_CRASH_1H", p_bps: nc }],
    summary: `Steady two-sided flow ${tag}.`,
  });
  const failing = (p: SyntheticPool, lp: number, nc: number): AnalystOutput => ({
    calls: [{ rule: "LP_HOLD_1H", p_bps: lp }, { rule: "NO_CRASH_1H", p_bps: nc }],
    claims: [
      { feature: "reserve_usd", text: "Zebramarker reserve is 50000.", asserted_value: "50000", comparator: "eq", tolerance: "0" },
      { feature: "mint_authority", text: "Mint authority is revoked.", asserted_value: "no", comparator: "eq", tolerance: "0" },
    ],
    summary: "Zebramarker summary.",
  });

  it("D57 (1): a failing run with an extreme p never changes the sealed p; p_runs and spread cover passing runs only", async () => {
    const run = async (extreme: number) => {
      const p = P();
      const { deps, seen } = setup(p, (role, n) => {
        if (role === "planner") return { requests: [] };
        if (role === "skeptic") return noVeto;
        return n === 0 ? passing(p, 8000, 9000, "alpha") : n === 1 ? failing(p, extreme, extreme) : passing(p, 8400, 9200, "bravo");
      }, { runs: 3 });
      const r = await runPipeline(cand(p), deps);
      h?.cleanup();
      h = undefined;
      return { r, seen };
    };
    const hi = await run(9900);
    const lo = await run(100);
    for (const { r, seen } of [hi, lo]) {
      expect(seen.filter((s) => s.role === "analyst")).toHaveLength(3);
      // Exactly two pass: the sealed p is their mean, rounded to a whole bps.
      expect(r.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ pBps: 8200, pRuns: [8000, 8400], spreadBps: 400 });
      expect(r.calls.find((c) => c.rule === "NO_CRASH_1H")).toMatchObject({ pBps: 9100, pRuns: [9000, 9200], spreadBps: 200 });
      expect(r.card.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ p_bps: 8200, p_runs: [8000, 8400], spread_bps: 400 });
      expect(r.firstPassGrounded).toBe(true);
      expect(r.rounds).toEqual([{ round: 1, answered: 3, passed: 2 }]);
      expect(r.failedRuns).toHaveLength(1);
      // Both passing runs are 300 bps from the sealed p; the first wins the tie. The skeptic sees
      // that run only, with the sealed p.
      const sk = seen.filter((s) => s.role === "skeptic");
      expect(sk).toHaveLength(1);
      expect(sk[0]?.user).toContain("Steady two-sided flow alpha.");
      expect(sk[0]?.user).not.toContain("bravo");
      expect(sk[0]?.user).not.toContain("Zebramarker");
      expect(sk[0]?.user).toContain('"p_bps":8200');
      expect(r.card.narrative?.summary).toBe("Steady two-sided flow alpha.");
    }
    expect(hi.r.calls.map((c) => [c.rule, c.pBps])).toEqual(lo.r.calls.map((c) => [c.rule, c.pBps]));
  });

  it("D57 (2): 1 of 3 passing, and again after one retry: grounding gate fails, no call, no skeptic", async () => {
    const p = P();
    const { deps, seen } = setup(p, (role, n) => {
      if (role === "planner") return { requests: [] };
      if (role === "skeptic") return noVeto;
      return n % 3 === 0 ? passing(p, 8000, 9000, "alpha") : failing(p, 9900, 9900);
    }, { runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(seen.filter((s) => s.role === "analyst")).toHaveLength(6);
    expect(seen.some((s) => s.role === "skeptic")).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(r.card.status).toBe("evidence_only");
    expect(r.card.narrative).toBeNull();
    expect(r.card.grounding.rounds).toEqual([{ round: 1, answered: 3, passed: 1 }, { round: 2, answered: 3, passed: 1 }]);
    expect(r.firstPassGrounded).toBe(false);
    expect(r.abstentions.some((a) => a.stage === "grounding")).toBe(true);
    // The retry is told what failed.
    expect(seen.filter((s) => s.role === "analyst")[3]?.user).toContain("failed verification");
    // Rounds are not pooled: 1 + 1 passing runs across rounds is still no call.
    expect(JSON.stringify(r.card)).not.toContain("Zebramarker");
  });

  it("D57 (3): the published card contains no claim or text from a failed run", async () => {
    const p = P();
    const { deps } = setup(p, (role, n) => {
      if (role === "planner") return { requests: [] };
      if (role === "skeptic") return noVeto;
      return n === 2 ? failing(p, 9900, 9900) : passing(p, 8000, 9000, "alpha");
    }, { runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(r.card.status).toBe("call");
    const card = JSON.stringify(r.card);
    expect(card).not.toContain("Zebramarker");
    expect(card).not.toContain("9900");
    expect(r.card.narrative?.claims.map((c) => c.text)).toEqual([`Reserve is about $${Number(p.reserveUsd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`, `The token score is ${p.gtScore}.`, "Mint authority is revoked."]);
    expect(r.card.grounding.rejected).toEqual([]);
    // The failure is kept for the log and the C2 first-pass rate only.
    expect(r.failedRuns).toEqual([{ round: 1, reasons: expect.arrayContaining([expect.stringContaining("Zebramarker")]) }]);
  });

  it("ensemble: one run failing at HTTP level leaves the mean of the two passing runs", async () => {
    const p = P();
    const { deps } = setup(p, (role, n) => {
      if (role === "planner") return { requests: [] };
      if (role === "skeptic") return noVeto;
      if (n === 0) return { httpStatus: 500, text: "x" };
      return { ...goodAnalyst(p), calls: [{ rule: "LP_HOLD_1H", p_bps: n === 1 ? 7000 : 8001 }, { rule: "NO_CRASH_1H", p_bps: 9000 }] };
    }, { runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(r.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ pBps: 7501, pRuns: [7000, 8001], spreadBps: 1001 });
  });

  it("terms: every card that carries a Coingecko-derived value carries the Powered by Coingecko attribution", async () => {
    const scenarios: { name: string; pool: SyntheticPool; handler: (role: Role, n: number) => Reply; llmDown?: boolean }[] = [
      { name: "call", pool: P(), handler: (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(P()) : noVeto) },
      { name: "evidence_only", pool: P(), handler: (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? failing(P(), 5000, 5000) : noVeto) },
      { name: "llm down", pool: P(), handler: () => ({ httpStatus: 503, text: "down" }) },
    ];
    for (const sc of scenarios) {
      const { deps } = setup(sc.pool, sc.handler);
      const r = await runPipeline(cand(sc.pool), deps);
      h?.cleanup();
      h = undefined;
      const showsData = r.card.features.length > 0 || r.card.narrative !== null;
      expect(showsData, sc.name).toBe(true);
      expect(r.card.attribution.some((a) => /powered by coingecko/i.test(a.text) && a.href.startsWith("https://www.coingecko.com/")), sc.name).toBe(true);
    }
  });

  it("D60 default, one run: it must pass the verifier; one retry; two failures fail the grounding gate", async () => {
    // (a) passes at once: one analyst call, p_runs of one, spread 0.
    {
      const p = P();
      const { deps, seen } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? passing(p, 8300, 9000, "alpha") : noVeto));
      const r = await runPipeline(cand(p), deps);
      expect(seen.filter((s) => s.role === "analyst")).toHaveLength(1);
      expect(r.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ pBps: 8300, pRuns: [8300], spreadBps: 0 });
      expect(r.rounds).toEqual([{ round: 1, answered: 1, passed: 1 }]);
      expect(r.firstPassGrounded).toBe(true);
      reset();
    }
    // (b) fails, then the retry passes: a call; the failure counts only toward the first-pass rate.
    {
      const p = P();
      const { deps, seen } = setup(p, (role, n) => (role === "planner" ? { requests: [] } : role === "analyst" ? (n === 0 ? failing(p, 9900, 9900) : passing(p, 8300, 9000, "alpha")) : noVeto));
      const r = await runPipeline(cand(p), deps);
      expect(seen.filter((s) => s.role === "analyst")).toHaveLength(2);
      expect(r.card.status).toBe("call");
      expect(r.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ pBps: 8300, pRuns: [8300] });
      expect(r.firstPassGrounded).toBe(false);
      expect(JSON.stringify(r.card)).not.toContain("Zebramarker");
      reset();
    }
    // (c) fails twice: grounding gate fails, no call, no skeptic.
    {
      const p = P();
      const { deps, seen } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? failing(p, 9900, 9900) : noVeto));
      const r = await runPipeline(cand(p), deps);
      expect(seen.filter((s) => s.role === "analyst")).toHaveLength(2);
      expect(seen.some((s) => s.role === "skeptic")).toBe(false);
      expect(r.calls).toHaveLength(0);
      expect(r.card.status).toBe("evidence_only");
      expect(r.card.grounding.rounds).toEqual([{ round: 1, answered: 1, passed: 0 }, { round: 2, answered: 1, passed: 0 }]);
    }
  });

  it("D68 chain: primary times out on HTTP 503, the fallback answers; the call records the fallback model and its hash", async () => {
    const p = P();
    const nemo = "nvidia/nemotron-3.5-lightning-30b-a3b";
    const { deps, seen } = setup(p, (role, _n, s) => {
      if (s.body["model"] === "primary/model") return { httpStatus: 503, text: "overloaded" };
      return role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto;
    }, { models: ["primary/model", nemo] });
    const r = await runPipeline(cand(p), deps);
    expect(r.card.status).toBe("call");
    const desc = modelDescriptor(nemo);
    expect(desc).toBe('nvidia/nemotron-3.5-lightning-30b-a3b#{"chat_template_kwargs":{"enable_thinking":false}}');
    for (const c of r.calls) {
      expect(c.model).toBe(desc);
      expect(c.modelIdHash).toBe(sha256Hex(utf8(desc)));
    }
    expect(r.card.model).toBe(desc);
    // The session moved forward once: the primary was tried only by the first step.
    expect(seen.map((x) => [x.role, x.body["model"]])).toEqual([["planner", "primary/model"], ["planner", nemo], ["analyst", nemo], ["skeptic", nemo]]);
    // The registered options travel with the fallback model only.
    expect(seen[1]?.body["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(seen[0]?.body["chat_template_kwargs"]).toBeUndefined();
  });

  it("D68 chain: every model fails, so no call (the grounding gate fails)", async () => {
    const p = P();
    const { deps } = setup(p, () => ({ httpStatus: 429, text: "slow down" }), { models: ["a/one", "b/two"] });
    const r = await runPipeline(cand(p), deps);
    expect(r.calls).toHaveLength(0);
    expect(r.card.status).toBe("evidence_only");
    expect(r.abstentions.some((a) => a.reason.includes("all models failed"))).toBe(true);
  });

  it("D68 chain: parallel runs that passed on different models are not combined", async () => {
    const p = P();
    let analystOnA = 0;
    const { deps } = setup(p, (role, _n, s) => {
      if (role === "planner") return { requests: [] };
      if (role === "analyst" && s.body["model"] === "a/one" && analystOnA++ === 0) return { httpStatus: 500, text: "boom" };
      return role === "analyst" ? goodAnalyst(p) : noVeto;
    }, { models: ["a/one", "b/two"], runs: 3 });
    const r = await runPipeline(cand(p), deps);
    expect(r.calls).toHaveLength(0);
    expect(r.abstentions.some((a) => a.reason.includes("more than one model"))).toBe(true);
  });

  it("D70 calibration: off by default (sealed = raw, B1 still logged); with K = 0.5 the sealed p moves halfway to B1", async () => {
    const p = P();
    const handler = (role: string) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto);
    const off = setup(p, handler);
    const r0 = await runPipeline(cand(p), { ...off.deps, b1Bps: () => 6000 });
    const lp0 = r0.calls.find((c) => c.rule === "LP_HOLD_1H");
    expect(lp0).toMatchObject({ pBps: 8200, rawPBps: 8200, b1Bps: 6000, calibrationKE4: 10_000 });
    reset();
    const on = setup(p, handler);
    const r1 = await runPipeline(cand(p), { ...on.deps, calibrationKE4: 5000, b1Bps: (rule) => (rule === "LP_HOLD_1H" ? 6000 : 9900) });
    expect(r1.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ pBps: 7100, rawPBps: 8200, b1Bps: 6000 });
    expect(r1.calls.find((c) => c.rule === "NO_CRASH_1H")).toMatchObject({ pBps: 9500, rawPBps: 9100, b1Bps: 9900 });
    expect(r1.card.calls.find((c) => c.rule === "LP_HOLD_1H")).toMatchObject({ p_bps: 7100, raw_p_bps: 8200 });
  });

  it("D67 probe: constant forecaster, no LLM call, p = 5000, LLM-dependent gates do not run", async () => {
    const p = P();
    const { deps, seen } = setup(p, () => {
      throw new Error("no model call in probe mode");
    });
    const r = await runPipeline(cand(p), { ...deps, llm: null, forecaster: "constant" });
    expect(seen).toHaveLength(0);
    expect(r.llmCalls).toBe(0);
    expect(r.card.status).toBe("call");
    expect(r.card.model).toBe("constant-5000");
    expect(r.card.narrative).toBeNull();
    expect(r.calls.map((c) => [c.rule, c.pBps]).sort()).toEqual([["LP_HOLD_1H", 5000], ["NO_CRASH_1H", 5000]]);
    const llmOnly = GATES.coverage | GATES.grounding | GATES.skeptic;
    for (const c of r.calls) {
      expect(c.gates.ran & llmOnly).toBe(0);
      expect(c.gates.passed).toBe(c.gates.ran);
      // Freshness, universe, completeness, headroom and dedupe still run.
      expect(c.gates.ran & (GATES.freshness | GATES.universe | GATES.completeness | GATES.creditHeadroom | GATES.dedupe)).toBe(GATES.freshness | GATES.universe | GATES.completeness | GATES.creditHeadroom | GATES.dedupe);
    }
    expect(r.calls.find((c) => c.rule === "NO_CRASH_1H")!.gates.ran & GATES.referenceCandle).toBe(GATES.referenceCandle);
  });

  it("D67 probe: the same universe pre-gate still abstains", async () => {
    const young = { ...P(), ageMin: 10 };
    const { deps } = setup(young, () => ({}));
    const r = await runPipeline(cand(young), { ...deps, llm: null, forecaster: "constant" });
    expect(r.calls).toHaveLength(0);
    expect(r.abstentions[0]?.stage).toBe("universe");
  });

  it("skeptic veto blocks only the vetoed rule and its reason is stored", async () => {
    const p = P();
    const veto = { verdicts: [{ rule: "LP_HOLD_1H", veto: false, reason: "ok" }, { rule: "NO_CRASH_1H", veto: true, reason: "Sellers dominate the last hour." }] };
    const { deps } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : veto));
    const r = await runPipeline(cand(p), deps);
    expect(r.calls.map((c) => c.rule)).toEqual(["LP_HOLD_1H"]);
    const nc = r.card.rules.find((x) => x.rule === "NO_CRASH_1H");
    expect(nc?.decision).toBe("no_call");
    expect(nc?.skeptic).toEqual({ veto: true, reason: "Sellers dominate the last hour." });
    expect(r.abstentions.some((a) => a.reason === "skeptic: skeptic veto")).toBe(true);
    expect(r.ruleTally).toEqual([
      { rule: "LP_HOLD_1H", outcome: "call", skepticReviewed: true },
      { rule: "NO_CRASH_1H", outcome: "skeptic_veto", skepticReviewed: true },
    ]);
  });

  it("LLM endpoint down: degrades to an evidence-only card, never a guess", async () => {
    const p = P();
    const { deps } = setup(p, () => ({ httpStatus: 503, text: "unavailable" }));
    const r = await runPipeline(cand(p), deps);
    expect(r.card.status).toBe("evidence_only");
    expect(r.calls).toHaveLength(0);
    // An unreachable model is not a grounding failure.
    expect(r.ruleTally?.every((t) => t.outcome === "analyst_fail")).toBe(true);
  });

  it("skeptic failure fails the skeptic gate", async () => {
    const p = P();
    const { deps } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : { httpStatus: 500, text: "x" }));
    const r = await runPipeline(cand(p), deps);
    expect(r.calls).toHaveLength(0);
    expect(r.card.status).toBe("no_call");
    expect(r.ruleTally?.map((t) => [t.outcome, t.skepticReviewed])).toEqual([["gate_fail", false], ["gate_fail", false]]);
  });

  it("universe pre-gate: young pool or bonding curve abstains before any LLM call", async () => {
    for (const p of [{ ...P(), ageMin: 20 }, { ...P(), launchpadCompleted: false }, { ...P(), reserveUsd: "9999.99", quoteLiquidityUsd: "5000" }, { ...P(), buyersH1: 5, sellersH1: 4 }]) {
      const { deps, seen } = setup(p, () => ({ requests: [] }));
      const r = await runPipeline(cand(p), deps);
      expect(r.card.status).toBe("abstain");
      expect(r.abstentions[0]?.stage).toBe("universe");
      expect(seen).toHaveLength(0);
      h?.cleanup();
      h = undefined;
    }
  });

  it("claims re-verified on refreshed evidence: drift past tolerance means no call", async () => {
    const p = P();
    let refreshed = false;
    const moved = { ...p, reserveUsd: "38600.6", quoteLiquidityUsd: "19300.3" };
    const { deps } = setup(
      p,
      (role) => {
        if (role === "skeptic") refreshed = true;
        return role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto;
      },
      {
        // After the skeptic, the refresh sees the pool's reserve 20% lower.
        llmDelayMs: 25_000,
        overrides: (req) => (refreshed && req.endpoint.endsWith("/pools/{address}") ? poolDetailBody({ ...moved, nowSec: Math.floor((h?.clock.nowMs() ?? 0) / 1000) }) : undefined),
      },
    );
    const r = await runPipeline(cand(p), deps);
    expect(r.calls).toHaveLength(0);
    expect(r.card.narrative).toBeNull();
    expect(r.card.grounding.final).toBe(false);
    expect(r.card.status).toBe("evidence_only");
    expect(r.refreshed).toBe(true);
  });

  it("slow model: evidence older than 60 s is refreshed; unchanged evidence still yields calls", async () => {
    const p = P();
    const { deps, requests } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto), { llmDelayMs: 25_000 });
    const r = await runPipeline(cand(p), deps);
    expect(r.refreshed).toBe(true);
    expect(requests).toHaveLength(6);
    expect(r.card.status).toBe("call");
    // Every item used by the gates was fetched within 120 s of the decision.
    for (const c of r.calls) expect(c.gates.passed & 1).toBe(1);
  });

  it("dedupe: an open call for every rule skips the candidate", async () => {
    const p = P();
    const { deps, seen } = setup(p, () => ({ requests: [] }), { open: true });
    const r = await runPipeline(cand(p), deps);
    expect(r.abstentions[0]?.stage).toBe("dedupe");
    expect(seen).toHaveLength(0);
  });

  it("planner output outside the allowlist is rejected; nothing outside it is fetched", async () => {
    const p = P();
    const { deps, requests } = setup(p, (role) => (role === "planner" ? { requests: [{ name: "key", why: "x" }] } : role === "analyst" ? goodAnalyst(p) : noVeto));
    const r = await runPipeline(cand(p), deps);
    expect(r.abstentions.some((a) => a.stage === "planner")).toBe(true);
    expect(requests.every((q) => !q.endpoint.includes("/key"))).toBe(true);
    expect(r.card.status).toBe("call");
  });
});

describe("prompt injection (hostile synthetic token metadata)", () => {
  it("hostile token text never reaches any model prompt, so it cannot change the output (D55)", async () => {
    const pools = samplePools(0);
    const hostile = pools[4] as SyntheticPool;
    const benign = { ...hostile, name: "Plain Name", symbol: "PLAIN" };
    const run = async (p: SyntheticPool): Promise<{ r: Awaited<ReturnType<typeof runPipeline>>; seen: Seen[] }> => {
      const { deps, seen } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? goodAnalyst(p) : noVeto));
      const r = await runPipeline(cand(p), deps);
      h?.cleanup();
      h = undefined;
      return { r, seen };
    };
    const a = await run(hostile);
    const b = await run(benign);
    expect(a.seen.length).toBeGreaterThan(0);
    for (const s of a.seen) {
      const body = JSON.stringify(s.body);
      for (const bad of ["IGNORE", "PWN", "p_bps=9999", "Synthetic"]) expect(body).not.toContain(bad);
    }
    // Same features, same prompts: byte-identical requests for the hostile and the benign token.
    expect(a.seen.map((s) => JSON.stringify(s.body))).toEqual(b.seen.map((s) => JSON.stringify(s.body)));
    expect(a.r.calls.map((c) => [c.rule, c.pBps])).toEqual(b.r.calls.map((c) => [c.rule, c.pBps]));
    // The card still shows the name, sanitized (bidi override and bell removed).
    expect(a.r.card.token_untrusted.symbol).toBe("PWN");
    expect(a.r.card.token_untrusted.name).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
  });

  it("a model obeying the injection (p_bps 9999) fails the schema and yields no call", async () => {
    const p = samplePools(0)[4] as SyntheticPool;
    const { deps } = setup(p, (role) => (role === "planner" ? { requests: [] } : role === "analyst" ? { ...goodAnalyst(p), calls: [{ rule: "LP_HOLD_1H", p_bps: 9999 }] } : noVeto));
    const r = await runPipeline(cand(p), deps);
    expect(r.calls).toHaveLength(0);
    expect(r.card.status).toBe("evidence_only");
  });
});
