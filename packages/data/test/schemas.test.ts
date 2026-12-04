import { describe, expect, it } from "vitest";
import { checkKeyStatus, checkLiquidityEvents, checkOhlcv, checkPoolDetail } from "../src/index.js";
import { enc, T0 } from "./helpers.js";

// Synthetic payloads shaped like the documented responses. No Coingecko response is used.
const ADDR = "SyntheticPool1111111111111111111111111111111";
const tx = { buys: 5, sells: 4, buyers: 3, sellers: 2 };
function pool(over: Record<string, unknown> = {}, id = `solana_${ADDR}`): unknown {
  return {
    data: {
      id,
      type: "pool",
      attributes: {
        address: ADDR,
        reserve_in_usd: "20000.00",
        base_token_price_usd: "0.00256",
        quote_token_balance: "60.5",
        base_token_liquidity_usd: "10000.00",
        quote_token_liquidity_usd: "10000.00",
        locked_liquidity_percentage: null,
        pool_created_at: "2026-12-06T10:00:00Z",
        transactions: { m5: tx, h1: tx, h24: tx },
        unknown_future_field: { anything: 1 },
        ...over,
      },
      relationships: { dex: { data: { id: "meteora-damm-v2", type: "dex" } }, base_token: { data: { id: "solana_SyntheticMint11111111111111111111111111" } } },
    },
  };
}

describe("payload schemas and invariants", () => {
  it("accepts a valid /key payload and tolerates unknown fields", () => {
    const r = checkKeyStatus(enc({ plan: "Other", rate_limit_request_per_minute: 500, monthly_call_credit: 500000, current_total_monthly_calls: 200, current_remaining_monthly_calls: 499800, api_key_monthly_call_credit: 1 }));
    expect(r.ok).toBe(true);
  });

  it("a missing required number is a typed failure, never a default of 0", () => {
    const r = checkKeyStatus(enc({ plan: "Other", rate_limit_request_per_minute: 500, current_total_monthly_calls: 1, current_remaining_monthly_calls: 1 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.join()).toContain("monthly_call_credit");
  });

  it("pool detail: valid, wrong address, wrong network, future creation, composition mismatch, float price", () => {
    expect(checkPoolDetail(enc(pool()), ADDR, T0).ok).toBe(true);
    expect(checkPoolDetail(enc(pool()), "Other111", T0).ok).toBe(false);
    expect(checkPoolDetail(enc(pool({}, `eth_${ADDR}`)), ADDR, T0).ok).toBe(false);
    expect(checkPoolDetail(enc(pool({ pool_created_at: "2026-12-07T00:00:00Z" })), ADDR, T0).ok).toBe(false);
    expect(checkPoolDetail(enc(pool({ quote_token_liquidity_usd: "10201.00" })), ADDR, T0).ok).toBe(false); // 1% off
    expect(checkPoolDetail(enc(pool({ quote_token_liquidity_usd: "10099.00" })), ADDR, T0).ok).toBe(true); // 0.495% off
    expect(checkPoolDetail(enc(pool({ base_token_price_usd: 0.00256 })), ADDR, T0).ok).toBe(false);
    expect(checkPoolDetail(enc(pool({ reserve_in_usd: "-1" })), ADDR, T0).ok).toBe(false);
  });

  it("OHLCV: newest first, aligned, low/high consistent", () => {
    const ok = { data: { attributes: { ohlcv_list: [[1796396460, 1.0, 1.2, 0.9, 1.1, 10], [1796396400, 1.0, 1.0, 1.0, 1.0, 0]] } } };
    expect(checkOhlcv(enc(ok), 60).ok).toBe(true);
    const ascending = { data: { attributes: { ohlcv_list: [[1796396400, 1, 1, 1, 1, 1], [1796396460, 1, 1, 1, 1, 1]] } } };
    expect(checkOhlcv(enc(ascending), 60).ok).toBe(false);
    const badLow = { data: { attributes: { ohlcv_list: [[1796396400, 1.0, 1.2, 1.05, 1.1, 1]] } } };
    expect(checkOhlcv(enc(badLow), 60).ok).toBe(false);
    const misaligned = { data: { attributes: { ohlcv_list: [[1796396401, 1, 1, 1, 1, 1]] } } };
    expect(checkOhlcv(enc(misaligned), 60).ok).toBe(false);
  });

  it("liquidity events: kinds, amounts and ordering", () => {
    const ev = (ts: string, kind: string, base = "1.5", quote = "2.0") => ({ attributes: { block_timestamp: ts, kind, base_token_amount: base, quote_token_amount: quote, volume_in_usd: "300.5", tx_hash: "sig" } });
    expect(checkLiquidityEvents(enc({ data: [ev("2026-12-06T12:05:00Z", "remove"), ev("2026-12-06T12:01:00Z", "add", "0")], meta: { next_cursor: null } })).ok).toBe(true);
    expect(checkLiquidityEvents(enc({ data: [ev("2026-12-06T12:05:00Z", "burn")], meta: { next_cursor: null } })).ok).toBe(false);
    expect(checkLiquidityEvents(enc({ data: [ev("2026-12-06T12:05:00Z", "add", "0", "0")], meta: { next_cursor: null } })).ok).toBe(false);
    expect(checkLiquidityEvents(enc({ data: [ev("2026-12-06T12:01:00Z", "add"), ev("2026-12-06T12:05:00Z", "add")], meta: { next_cursor: null } })).ok).toBe(false);
    expect(checkLiquidityEvents(enc({ data: [], meta: {} })).ok).toBe(false); // next_cursor must be present
    expect(checkLiquidityEvents(enc("not an object")).ok).toBe(false);
    expect(checkLiquidityEvents(new Uint8Array([0xff, 0xfe])).ok).toBe(false);
  });
});
