// The check route on SYNTHETIC CoinGecko answers and a scripted model. No network.
import { describe, expect, it } from "vitest";
import { liquidityEventsBody, ohlcvBody, poolDetailBody, samplePools as synthPools, tokenInfoBody, topHoldersBody, tradesBody, type SyntheticPool } from "@tailcall/agent";
import { checkPool, makeHandler, type BaseRates, type CheckResult } from "../src/check.js";

// Valid base58 addresses (the synthetic fixtures use "Pool", which base58 does not allow).
const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
const rates: BaseRates = { LP_HOLD_1H: { resolved: 56, yes: 28 }, NO_CRASH_1H: { resolved: 36, yes: 21 } };

function pool(): SyntheticPool {
  const p = synthPools(Math.floor(Date.now() / 1000))[0] as SyntheticPool;
  return { ...p, pool: POOL, baseToken: MINT, nowSec: Math.floor(Date.now() / 1000) };
}

const keyBody = { plan: "Analyst", rate_limit_request_per_minute: 500, monthly_call_credit: 500_000, current_total_monthly_calls: 1000, current_remaining_monthly_calls: 499_000 };

function roleOf(system: string): "planner" | "analyst" | "skeptic" {
  if (system.includes("You choose which extra")) return "planner";
  if (system.includes("You are the analyst")) return "analyst";
  return "skeptic";
}

function fakeFetch(opts: { analystP?: [number, number]; missing?: boolean; analystStatus?: number; analystErrorBody?: string } = {}) {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const fn = async (u: string, init?: RequestInit): Promise<Response> => {
    urls.push(u);
    headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
    const url = new URL(u);
    if (url.hostname === "llm.invalid") {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const role = roleOf(body.messages[0]?.content ?? "");
      if (role === "analyst" && opts.analystStatus !== undefined) return new Response(opts.analystErrorBody ?? "unauthorized", { status: opts.analystStatus });
      const p = pool();
      const [lp, nc] = opts.analystP ?? [9300, 9400];
      const reply =
        role === "planner"
          ? { requests: [] }
          : role === "analyst"
            ? {
                calls: [{ rule: "LP_HOLD_1H", p_bps: lp }, { rule: "NO_CRASH_1H", p_bps: nc }],
                claims: [
                  { feature: "reserve_usd", text: "Reserve is about {{reserve_usd}}.", asserted_value: p.reserveUsd, comparator: "eq", tolerance: "0" },
                  { feature: "gt_score", text: "The token score is {{gt_score}}.", asserted_value: String(p.gtScore), comparator: "eq", tolerance: "0" },
                  { feature: "mint_authority", text: "Mint authority is revoked.", asserted_value: "no", comparator: "eq", tolerance: "0" },
                ],
                summary: "Liquidity near {{reserve_usd}} with two-sided flow.",
              }
            : { verdicts: [{ rule: "LP_HOLD_1H", veto: false, reason: "Supported." }, { rule: "NO_CRASH_1H", veto: false, reason: "Supported." }] };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    }
    const path = url.pathname.replace(/^\/api\/v3/, "");
    const p = pool();
    let body: unknown;
    if (path === "/key") body = keyBody;
    else if (opts.missing) body = undefined;
    else if (path === `/onchain/networks/solana/pools/${POOL}`) body = poolDetailBody(p);
    else if (path === `/onchain/networks/solana/tokens/${MINT}/info`) body = tokenInfoBody(p);
    else if (path.endsWith("/ohlcv/minute")) body = url.searchParams.get("aggregate") === "5" ? ohlcvBody(p, 300, 288) : ohlcvBody(p);
    else if (path === `/onchain/simple/networks/solana/token_price/${MINT}`) {
      const own = (poolDetailBody(p) as { data: { attributes: { base_token_price_usd: string } } }).data.attributes.base_token_price_usd;
      body = { data: { id: "x", type: "simple_token_price", attributes: { token_prices: { [MINT]: String(Number(own) * 1.01) }, total_reserve_in_usd: { [MINT]: "123456.5" }, last_trade_timestamp: { [MINT]: String(Math.floor(Date.now() / 1000)) } } } };
    }
    else if (path.endsWith("/top_holders")) body = topHoldersBody(p);
    else if (path.endsWith("/trades")) body = tradesBody(p);
    else if (path.endsWith("/liquidity_events")) body = liquidityEventsBody(p);
    if (body === undefined) return new Response(JSON.stringify({ status: { error_code: 404, error_message: "Not found" } }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fn, urls, headers };
}

const env = { COINGECKO_API_KEY: "CG-test-key-0000000000", LLM_BASE_URL: "https://llm.invalid/v1", LLM_API_KEY: "llm-test-key-000000", LLM_MODELS: "test-model" };

describe("check a pool (synthetic)", () => {
  it("returns calibrated p for both rules, with B1 from the sealed base rates and K = 0.1 by default", async () => {
    const f = fakeFetch();
    const r = (await checkPool(POOL, { env, baseRates: rates, fetchFn: f.fn })) as CheckResult;
    expect(r.ok).toBe(true);
    expect(r.calibration_k).toBe("0.1");
    expect(r.base_token).toBe(MINT);
    expect(r.status).toBe("call");
    const lp = r.rules.find((x) => x.rule === "LP_HOLD_1H");
    const nc = r.rules.find((x) => x.rule === "NO_CRASH_1H");
    expect(lp?.b1_bps).toBe(5000);
    expect(nc?.b1_bps).toBe(5833);
    // p = B1 + K × (raw − B1): 5000 + 0.1 × 4300 = 5430; 5833 + 0.1 × 3567 ≈ 6190.
    expect(lp?.raw_p_bps).toBe(9300);
    expect(lp?.p_bps).toBe(5430);
    expect(nc?.p_bps).toBeGreaterThanOrEqual(6189);
    expect(nc?.p_bps).toBeLessThanOrEqual(6190);
    expect(lp?.decision).toBe("call");
    expect(r.narrative?.claims).toHaveLength(3);
    expect(r.features.length).toBeGreaterThan(10);
    for (const feat of r.features) for (const e of feat.evidence) expect(e.endpoint).toMatch(/^\/onchain\//);
    expect(r.attribution.map((a) => a.text)).toContain("Powered by CoinGecko");
    // Only the pro API and the model were called; the key went only to CoinGecko.
    f.urls.forEach((u, i) => {
      const host = new URL(u).hostname;
      expect(["pro-api.coingecko.com", "llm.invalid"]).toContain(host);
      if (host === "llm.invalid") expect(JSON.stringify(f.headers[i])).not.toContain(env.COINGECKO_API_KEY);
    });
    // The answer never carries the keys.
    expect(JSON.stringify(r)).not.toContain(env.COINGECKO_API_KEY);
    expect(JSON.stringify(r)).not.toContain(env.LLM_API_KEY);
  });

  it("adds CoinGecko's token price as a market cross-check and an explanation per policy, without touching the receipt hash", async () => {
    const r = (await checkPool(POOL, { env, baseRates: rates, fetchFn: fakeFetch().fn })) as CheckResult;
    expect(r.market?.endpoint).toBe("/onchain/simple/networks/solana/token_price/{addresses}");
    expect(r.market?.gap_bps).toBe(99); // the fake CoinGecko price is 1% above the pool's: 0.01 / 1.01 of the reference
    expect(r.market?.reserve_usd).toBe("123456.5");
    expect(Object.keys(r.why)).toEqual(["conservative", "balanced", "speculative"]);
    expect(r.why.speculative.decision).toBe("PASS");
    expect(r.why.conservative.decision).toBe("BLOCK");
    expect(r.why.conservative.reasons[0]?.text).toContain("75%");
  });

  it("a failing token price read only leaves the cross-check out", async () => {
    const f = fakeFetch();
    const fn = (async (u: string, i?: RequestInit) => (u.includes("/onchain/simple/") ? new Response("{}", { status: 500 }) : f.fn(u, i))) as typeof fetch;
    const r = (await checkPool(POOL, { env, baseRates: rates, fetchFn: fn })) as CheckResult;
    expect(r.ok).toBe(true);
    expect(r.market).toBeNull();
  });

  it("honours CALIBRATION_K=1 (raw p passes through)", async () => {
    const r = (await checkPool(POOL, { env: { ...env, CALIBRATION_K: "1" }, baseRates: rates, fetchFn: fakeFetch().fn })) as CheckResult;
    expect(r.rules.find((x) => x.rule === "LP_HOLD_1H")?.p_bps).toBe(9300);
  });

  it("a pasted pool still has to pass the other universe gates", async () => {
    const f = fakeFetch();
    const young = async (u: string, i?: RequestInit) => {
      const res = await f.fn(u, i);
      if (!u.includes(`/pools/${POOL}?`) && !u.endsWith(`/pools/${POOL}`)) return res;
      const doc = (await res.json()) as { data: { attributes: Record<string, unknown> } };
      doc.data.attributes["pool_created_at"] = new Date().toISOString();
      return new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } });
    };
    const r = (await checkPool(POOL, { env, baseRates: rates, fetchFn: young })) as CheckResult;
    expect(r.status).toBe("abstain");
    expect(r.abstain_reason).toContain("younger than 30 minutes");
  });

  it("evidence only when no model is configured", async () => {
    const r = (await checkPool(POOL, { env: { COINGECKO_API_KEY: env.COINGECKO_API_KEY }, baseRates: rates, fetchFn: fakeFetch().fn })) as CheckResult;
    expect(r.ok).toBe(true);
    expect(r.narrative).toBeNull();
    expect(r.features.length).toBeGreaterThan(10);
  });

  it("names a short, key-free reason when every analyst call fails", async () => {
    const f = fakeFetch({ analystStatus: 401, analystErrorBody: `invalid key ${env.LLM_API_KEY}; base ${env.LLM_BASE_URL}; CANARY-REQUEST-BODY` });
    const r = (await checkPool(POOL, { env, baseRates: rates, fetchFn: f.fn })) as CheckResult;
    expect(r.status).toBe("evidence_only");
    expect(r.abstain_reason).toContain("analyst returned no valid answer");
    expect(r.abstain_reason).toContain("language model request failed: HTTP 401");
    const body = JSON.stringify(r);
    expect(body).not.toContain(env.LLM_API_KEY);
    expect(body).not.toContain(env.LLM_BASE_URL);
    expect(body).not.toContain("CANARY-REQUEST-BODY");
  });

  it("rejects a bad address, a missing key and an unknown pool", async () => {
    expect(await checkPool("not-a-pool", { env, baseRates: rates, fetchFn: fakeFetch().fn })).toMatchObject({ ok: false, status: 400 });
    expect(await checkPool(POOL, { env: {}, baseRates: rates, fetchFn: fakeFetch().fn })).toMatchObject({ ok: false, status: 503 });
    expect(await checkPool(POOL, { env, baseRates: rates, fetchFn: fakeFetch({ missing: true }).fn })).toMatchObject({ ok: false, status: 404 });
  });

  it("handler: GET only, validates the address, never caches", async () => {
    const h = makeHandler(rates);
    const call = async (method: string, url: string, headers: Record<string, string> = {}) => {
      const out = { status: 0, headers: {} as Record<string, string>, body: "" };
      const res = {
        set statusCode(v: number) { out.status = v; },
        setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = v; },
        end(b: string) { out.body = b ?? ""; },
      };
      await h({ method, url, headers, socket: { remoteAddress: "127.0.0.1" } } as never, res as never);
      return out;
    };
    expect((await call("POST", "/api/check?pool=" + POOL)).status).toBe(405);
    const mcp = await call("GET", "/api/check?mcp=1");
    expect(mcp.status).toBe(200);
    expect(mcp.headers["content-type"]).toContain("text/html");
    expect(mcp.body).toContain("Tailcall MCP server");
    expect(mcp.body).toContain("tools/list");
    const stream = await call("GET", "/api/check?mcp=1", { accept: "text/event-stream" });
    expect(stream.status).toBe(405);
    expect(stream.headers["allow"]).toBe("POST");
    expect(stream.headers["content-type"]).toContain("application/json");
    expect(stream.body).toContain("Use POST");
    const bad = await call("GET", "/api/check?pool=nope");
    expect(bad.status).toBe(400);
    expect(bad.headers["cache-control"]).toBe("no-store");
    expect(bad.headers["x-data-attribution"]).toBe("Powered by CoinGecko");
  });
});
