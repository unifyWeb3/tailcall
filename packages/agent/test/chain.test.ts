// D68: the LLM fallback chain (order, fallback triggers, circuit breaker, forward-only sessions)
// and its configuration.
import { describe, expect, it } from "vitest";
import { FakeClock } from "@tailcall/data";
import { healthProbePlan, LLM_BREAKER_COOLDOWN_MS, LLM_BREAKER_THRESHOLD, LLM_HEALTH_TIMEOUT_MS, LLM_TIMEOUT_MS, LlmClient, parseLlmConfig, shouldFallBack, type LlmFetch, type LlmRequest } from "../src/index.js";

const req: LlmRequest = { purpose: "analyst", system: "s", user: "u", schemaName: "x", schema: { type: "object" }, maxTokens: 10, mode: "json_schema" };
const ok = (model: string): Response => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ by: model }) }, finish_reason: "stop" }] }), { status: 200 });

function chain(models: string[], reply: (model: string) => Response | "hang"): { llm: LlmClient; sent: string[]; clock: FakeClock } {
  const sent: string[] = [];
  const clock = new FakeClock(1_796_000_000_000);
  const f: LlmFetch = async (_u, init) => {
    const model = (JSON.parse(init.body) as { model: string }).model;
    sent.push(model);
    const r = reply(model);
    if (r === "hang") throw new Error("network down");
    return r;
  };
  const [model, ...fallbacks] = models as [string, ...string[]];
  return { llm: new LlmClient({ baseUrl: "https://llm.invalid/v1", model, fallbacks, timeoutMs: 1000 }, "fake-llm-key-000000", f, clock), sent, clock };
}

describe("D68 fallback chain", () => {
  it("falls back on 429, 5xx, network failure and empty content, in order", async () => {
    const empty = new Response(JSON.stringify({ choices: [{ message: { content: null, reasoning_content: "..." }, finish_reason: "length" }] }), { status: 200 });
    const { llm, sent } = chain(["a/1", "b/2", "c/3", "d/4", "e/5"], (m) => (m === "a/1" ? new Response("x", { status: 429 }) : m === "b/2" ? new Response("x", { status: 502 }) : m === "c/3" ? "hang" : m === "d/4" ? empty : ok(m)));
    const r = await llm.complete(req);
    expect(r.error).toBeNull();
    expect(r.model).toBe("e/5");
    expect(r.descriptor).toBe("e/5");
    expect(sent).toEqual(["a/1", "b/2", "c/3", "d/4", "e/5"]);
  });

  it("does not fall back on HTTP 400 (the step retries json_object on the same model)", async () => {
    const { llm, sent } = chain(["a/1", "b/2"], (m) => (m === "a/1" ? new Response("bad schema", { status: 400 }) : ok(m)));
    const r = await llm.complete(req);
    expect(r.error).toMatch(/^HTTP 400/);
    expect(sent).toEqual(["a/1"]);
    expect(shouldFallBack("HTTP 400: x")).toBe(false);
    expect(shouldFallBack("timeout")).toBe(true);
  });

  it("opens a model's breaker after 3 failures, skips it while open, probes it after the cooldown", async () => {
    let aDown = true;
    const { llm, sent, clock } = chain(["a/1", "b/2"], (m) => (m === "a/1" && aDown ? new Response("x", { status: 503 }) : ok(m)));
    for (let i = 0; i < LLM_BREAKER_THRESHOLD; i++) await llm.complete(req);
    expect(llm.breaker("a/1").state).toBe("open");
    sent.length = 0;
    expect((await llm.complete(req)).model).toBe("b/2");
    expect(sent).toEqual(["b/2"]);
    clock.advance(LLM_BREAKER_COOLDOWN_MS);
    aDown = false;
    sent.length = 0;
    expect((await llm.complete(req)).model).toBe("a/1");
    expect(sent).toEqual(["a/1"]);
    expect(llm.breaker("a/1").state).toBe("closed");
  });

  it("a session only moves forward: after a fallback, later steps start at the fallback model", async () => {
    let first = true;
    const { llm, sent } = chain(["a/1", "b/2"], (m) => {
      if (m === "a/1" && first) {
        first = false;
        return new Response("x", { status: 503 });
      }
      return ok(m);
    });
    const s = llm.session();
    expect((await s.complete(req)).model).toBe("b/2");
    expect((await s.complete(req)).model).toBe("b/2");
    // A new session (next candidate) starts at the head again.
    expect((await llm.session().complete(req)).model).toBe("a/1");
    expect(sent).toEqual(["a/1", "b/2", "b/2", "a/1"]);
  });

  it("every model failing gives one error naming each failure, and no descriptor", async () => {
    const { llm } = chain(["a/1", "b/2"], () => new Response("x", { status: 503 }));
    const r = await llm.complete(req);
    expect(r.error).toMatch(/^all models failed \(a\/1: HTTP 503.*; b\/2: HTTP 503/);
    expect(r.descriptor).toBeNull();
    expect(r.json).toBeUndefined();
  });

  it("config: LLM_MODELS is the ordered chain with a 45 s timeout; malformed, duplicate or conflicting settings refuse", () => {
    const base = { LLM_BASE_URL: "https://llm.invalid/v1", LLM_API_KEY: "fake-llm-key-000000" };
    const { config } = parseLlmConfig({ ...base, LLM_MODELS: "a/1, b/2" });
    expect([config.model, ...(config.fallbacks ?? [])]).toEqual(["a/1", "b/2"]);
    expect(config.timeoutMs).toBe(LLM_TIMEOUT_MS);
    expect(LLM_TIMEOUT_MS).toBe(45_000);
    expect(parseLlmConfig({ ...base, LLM_MODEL: "a/1" }).config.model).toBe("a/1");
    expect(parseLlmConfig({ ...base, LLM_MODEL: "a/1", LLM_MODELS: "a/1,b/2" }).config.model).toBe("a/1");
    expect(() => parseLlmConfig({ ...base, LLM_MODEL: "z/9", LLM_MODELS: "a/1,b/2" })).toThrow(/disagree/);
    expect(() => parseLlmConfig({ ...base, LLM_MODELS: "a/1,a/1" })).toThrow(/twice/);
    expect(() => parseLlmConfig({ ...base, LLM_MODELS: "a/1,minimax m3" })).toThrow(/malformed/);
    expect(() => parseLlmConfig({ ...base, LLM_MODELS: "a/1,," })).toThrow(/malformed/);
  });

  it("per-model timeout: minimax 60 s, nemotron and any other model the 45 s default; the health probe: primary 20 s with one retry, fallbacks 8 s (D79)", async () => {
    const { llm } = chain(["minimaxai/minimax-m3.1-flash", "nvidia/nemotron-3.5-lightning-30b-a3b"], (m) => ok(m));
    expect(llm.timeoutFor("minimaxai/minimax-m3.1-flash")).toBe(60_000);
    expect(llm.timeoutFor("nvidia/nemotron-3.5-lightning-30b-a3b")).toBe(1000); // this test's configured default
    expect(new LlmClient(parseLlmConfig({ LLM_BASE_URL: "https://llm.invalid/v1", LLM_API_KEY: "fake-llm-key-000000", LLM_MODELS: "nvidia/nemotron-3.5-lightning-30b-a3b" }).config, "fake-llm-key-000000", async () => ok("x"), new FakeClock(0)).timeoutFor("nvidia/nemotron-3.5-lightning-30b-a3b")).toBe(45_000);
    expect(LLM_HEALTH_TIMEOUT_MS).toBe(8_000);
    expect([healthProbePlan(0), healthProbePlan(1)]).toEqual([{ timeoutMs: 20_000, attempts: 2 }, { timeoutMs: 8_000, attempts: 1 }]);
  });

  it("the primary's probe retries once: a first timeout then an answer is ok, and its breaker stays closed", async () => {
    let n = 0;
    const clock = new FakeClock(0);
    const llm = new LlmClient(parseLlmConfig({ LLM_BASE_URL: "https://llm.invalid/v1", LLM_API_KEY: "fake-llm-key-000000", LLM_MODELS: "a/1,b/2" }).config, "fake-llm-key-000000", async (_u, init) => {
      const m = (JSON.parse(init.body) as { model: string }).model;
      if (m === "a/1" && n++ === 0) throw new Error("simulated timeout");
      return ok(m);
    }, clock);
    const h = await llm.healthProbe();
    expect(h.map((x) => [x.model, x.status, x.attempts])).toEqual([["a/1", "ok", 2], ["b/2", "ok", 1]]);
    expect(llm.breakerRecords().find((b) => b.model === "a/1")?.state).toBe("closed");
  });
});
