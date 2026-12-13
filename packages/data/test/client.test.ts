import { afterEach, describe, expect, it } from "vitest";
import {
  BudgetExceededError,
  CircuitBreaker,
  CircuitOpenError,
  CreditHeadroomError,
  HttpStatusError,
  EndpointNotAllowedError,
  endpointAllowed,
  SecretInRequestError,
  TransportError,
} from "../src/index.js";
import { FAKE_KEY, harness, response, ScriptedProvider, seedKeyStatus, type Harness } from "./helpers.js";

const POOL = "/onchain/networks/solana/pools/{address}";
const P = { network: "solana", address: "SyntheticPool1111111111111111111111111111111" };
let h: Harness;
afterEach(() => h.cleanup());

describe("simulated 429", () => {
  it("honours Retry-After, retries once, then succeeds; both attempts cost a credit", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(429, { status: { error_code: 429 } }, { "retry-after": "7" }), () => response(200, { ok: 1 })])));
    seedKeyStatus(h);
    const before = h.clock.nowMs();
    const r = await h.client.get(POOL, P);
    expect(r.status).toBe(200);
    expect(r.attempts).toBe(2);
    expect(prov.requests).toHaveLength(2);
    expect(h.clock.sleeps.some((ms) => ms >= 7000)).toBe(true);
    expect(h.clock.nowMs() - before).toBeGreaterThanOrEqual(7000);
    expect(h.credits.creditsSince(0)).toBe(2);
    expect(h.client.creditsThisCycle).toBe(2);
    // Only the successful body is stored as evidence.
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM evidence").get() as { n: number }).n).toBe(1);
  });

  it("gives up after one retry with a typed error and never loops", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(429, {}, { "retry-after": "2" })])));
    seedKeyStatus(h);
    await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(HttpStatusError);
    expect(prov.requests).toHaveLength(2);
    expect(h.credits.creditsSince(0)).toBe(2);
  });

  it("a Retry-After HTTP date is honoured too", async () => {
    h = harness((c) => new ScriptedProvider(c, [() => response(429, {}, { "retry-after": new Date(c.nowMs() + 12_000).toUTCString() }), () => response(200, {})]));
    seedKeyStatus(h);
    await h.client.get(POOL, P);
    expect(Math.max(...h.clock.sleeps)).toBeGreaterThanOrEqual(11_000);
  });
});

describe("circuit breaker", () => {
  it("opens after repeated 5xx, refuses without sending or spending, half-opens after cooldown", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(503, {})])), { maxRetries: 0, breaker: (c) => new CircuitBreaker(c, 3, 60_000) });
    seedKeyStatus(h);
    for (let i = 0; i < 3; i++) await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(HttpStatusError);
    expect(h.client.breaker.state).toBe("open");
    await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(prov.requests).toHaveLength(3);
    expect(h.credits.creditsSince(0)).toBe(3);
    h.clock.advance(60_000);
    expect(h.client.breaker.state).toBe("half_open");
    await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(HttpStatusError); // the single probe fails
    expect(h.client.breaker.state).toBe("open");
    expect(prov.requests).toHaveLength(4);
  });

  it("transport timeouts count as failures and are retried once", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => new TransportError(POOL, "timeout"), () => response(200, {})])));
    seedKeyStatus(h);
    const r = await h.client.get(POOL, P);
    expect(r.status).toBe(200);
    expect(prov.requests).toHaveLength(2);
    expect(h.credits.creditsSince(0)).toBe(2);
  });
});

describe("singleflight and pacing", () => {
  it("identical concurrent requests share one call", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(200, { x: 1 })], 20)));
    seedKeyStatus(h);
    const [a, b] = await Promise.all([h.client.get(POOL, P), h.client.get(POOL, { address: P.address, network: P.network })]);
    expect(prov.requests).toHaveLength(1);
    expect(a.fetchId).toBe(b.fetchId);
    await h.client.get(POOL, P);
    expect(prov.requests).toHaveLength(2); // shared only while in flight
  });

  it("the token bucket paces requests to the RPM budget", async () => {
    h = harness((c) => new ScriptedProvider(c, [() => response(200, {})]), { rpm: 60 }); // burst 6, then 1 per second
    seedKeyStatus(h, 499_999);
    const start = h.clock.nowMs();
    for (let i = 0; i < 16; i++) await h.client.get(POOL, { ...P, page: String(i) });
    expect(h.clock.nowMs() - start).toBeGreaterThanOrEqual(10_000 - 5);
  });
});

describe("credit guards", () => {
  it("refuses beyond the cycle budget without sending", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(200, {})])));
    seedKeyStatus(h);
    h.client.startCycle(2);
    await h.client.get(POOL, { ...P, page: "1" });
    await h.client.get(POOL, { ...P, page: "2" });
    await expect(h.client.get(POOL, { ...P, page: "3" })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(prov.requests).toHaveLength(2);
  });

  it("abstains when projected monthly headroom is under 20%, and when it is unknown", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(200, {})])));
    await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(CreditHeadroomError); // no /key reading yet
    seedKeyStatus(h, 99_999); // 19.99%
    await expect(h.client.get(POOL, P)).rejects.toBeInstanceOf(CreditHeadroomError);
    await h.client.get("/key", {}, { headroomExempt: true }); // /key itself is allowed
    expect(prov.requests).toHaveLength(1);
  });
});

describe("endpoint allowlist (README, Data and terms)", () => {
  it("sends only Solana on-chain endpoints and /key; anything else is refused before sending or spending", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(200, {}), () => response(200, {})])));
    seedKeyStatus(h);
    for (const bad of ["/simple/price", "/coins/markets", "/onchain/networks/eth/pools/{address}", "/onchain/networks/{network}/pools/{address}", "/onchain/networks/solana/../../coins/list", "/key/extra"]) {
      const err = await h.client.get(bad, P).catch((e: unknown) => e);
      expect(err, bad).toBeInstanceOf(EndpointNotAllowedError);
    }
    expect(prov.requests).toHaveLength(0);
    expect(h.client.creditsThisCycle).toBe(0);
    await h.client.get(POOL, P);
    await h.client.get("/key", {}, { headroomExempt: true });
    expect(prov.requests).toHaveLength(2);
    expect(endpointAllowed("/onchain/networks/solana/pools/{address}/liquidity_events")).toBe(true);
  });
});

describe("endpoint allow-list", () => {
  it("allows the Solana token price endpoint and nothing else outside the on-chain prefix", () => {
    expect(endpointAllowed("/onchain/simple/networks/solana/token_price/{addresses}")).toBe(true);
    expect(endpointAllowed("/onchain/simple/networks/eth/token_price/{addresses}")).toBe(false);
    expect(endpointAllowed("/onchain/simple/networks/solana/token_price/abc")).toBe(false);
    expect(endpointAllowed("/simple/price")).toBe(false);
    expect(endpointAllowed("/key")).toBe(true);
  });
});

describe("secrets", () => {
  it("refuses a request whose params contain the key, without echoing it", async () => {
    let prov!: ScriptedProvider;
    h = harness((c) => (prov = new ScriptedProvider(c, [() => response(200, {})])));
    seedKeyStatus(h);
    const err = await h.client.get(POOL, { ...P, x_cg_pro_api_key: FAKE_KEY }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretInRequestError);
    expect(String(err)).not.toContain(FAKE_KEY);
    expect(prov.requests).toHaveLength(0);
  });

  it("logs never contain the key", async () => {
    h = harness((c) => new ScriptedProvider(c, [() => response(429, {}), () => response(200, {})]));
    seedKeyStatus(h);
    await h.client.get(POOL, P);
    expect(h.logs.length).toBeGreaterThan(0);
    expect(h.logs.join("")).not.toContain(FAKE_KEY);
  });
});
