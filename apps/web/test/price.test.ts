// The trade price check: gap math, blocks, the CoinGecko round trip on a fake network, and the offline
// verifier accepting an honest receipt and refusing every kind of edit.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { buildPriceReceipt, gapBps, parsePriceInput, priceBlocks, STALE_SECS, type PriceReceipt, type PriceReference } from "../src/price.js";
import { checkTradePrice } from "../src/trade.js";

const run = promisify(execFile);
const SCRIPT = join(fileURLToPath(new URL("../../..", import.meta.url)), "scripts/verify-receipt.mjs");
const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
const NOW = "2026-12-13T12:00:00.000Z";
const NOW_S = Math.floor(Date.parse(NOW) / 1000);
const ref = (over: Partial<PriceReference> = {}): PriceReference => ({ price_usd: "1.00", reserve_usd: "250000", last_trade_ts: NOW_S - 30, fetched_at: NOW, ...over });
const input = (quote: string, max = 300) => ({ token: MINT, quote_price_usd: quote, max_gap_bps: max });

async function verify(r: unknown): Promise<{ code: number; stdout: string }> {
  const file = join(mkdtempSync(join(tmpdir(), "tailcall-price-")), "r.json");
  writeFileSync(file, JSON.stringify(r));
  try {
    return { code: 0, stdout: (await run(process.execPath, [SCRIPT, file])).stdout };
  } catch (e) {
    const x = e as { code?: number; stdout?: string };
    return { code: x.code ?? 1, stdout: x.stdout ?? "" };
  }
}

describe("gap and blocks", () => {
  it("measures the gap in whole basis points of the reference, both directions", () => {
    expect(gapBps("1.03", "1.00")).toBe(300);
    expect(gapBps("0.97", "1.00")).toBe(300);
    expect(gapBps("1", "1")).toBe(0);
    expect(gapBps("1", null)).toBeNull();
    expect(gapBps("1", "0")).toBeNull();
    expect(gapBps("-1", "1")).toBeNull();
  });

  it("passes inside the limit, blocks past it, and the limit itself passes", () => {
    const f = (q: string) => priceBlocks({ quote: q, reference: "1.00", lastTradeTs: NOW_S - 30, maxGapBps: 300, checkedAt: NOW });
    expect(f("1.03")).toEqual([]);
    expect(f("1.0301")).toEqual(["PRICE_GAP_TOO_WIDE"]);
    expect(f("0.90")).toEqual(["PRICE_GAP_TOO_WIDE"]);
  });

  it("blocks a reported last trade that is too old, and a missing price; an unreported time is not stale", () => {
    const base = { quote: "1.00", reference: "1.00", maxGapBps: 300, checkedAt: NOW };
    expect(priceBlocks({ ...base, lastTradeTs: NOW_S - STALE_SECS })).toEqual([]);
    expect(priceBlocks({ ...base, lastTradeTs: NOW_S - STALE_SECS - 1 })).toEqual(["PRICE_REFERENCE_STALE"]);
    // The live endpoint often omits the time (observed 2026-12-13): not a block on its own.
    expect(priceBlocks({ ...base, lastTradeTs: null })).toEqual([]);
    expect(priceBlocks({ ...base, reference: null, lastTradeTs: NOW_S })).toEqual(["PRICE_DATA_MISSING"]);
  });
});

describe("input validation", () => {
  it("accepts numbers and numeric strings, defaults the limit and bounds it", () => {
    expect(parsePriceInput(1.5, undefined)).toEqual({ ok: true, quote_price_usd: "1.5", max_gap_bps: 300 });
    expect(parsePriceInput("0.0123", "50")).toEqual({ ok: true, quote_price_usd: "0.0123", max_gap_bps: 50 });
    for (const bad of [0, -1, "abc", "", NaN, Infinity, 1e13, undefined, null]) expect(parsePriceInput(bad, undefined).ok).toBe(false);
    for (const bad of [9, 2001, 12.5, "x"]) expect(parsePriceInput(1, bad).ok).toBe(false);
  });
});

describe("receipt and offline verifier", () => {
  it("builds a PASS receipt that the verifier accepts, and says what it checked", async () => {
    const r = buildPriceReceipt(input("1.01"), ref(), NOW);
    expect(r.decision).toBe("PASS");
    expect(r.gap_bps).toBe(100);
    expect(r.direction).toBe("quote_above_market");
    expect(r.source.endpoint).toBe("/onchain/simple/networks/solana/token_price/{addresses}");
    const v = await verify(r);
    expect(v.code).toBe(0);
    expect(v.stdout).toContain("VERIFIES");
    expect(v.stdout).toContain("gap 100 bps");
  });

  it("builds a BLOCK receipt for a wide gap that also verifies", async () => {
    const r = buildPriceReceipt(input("1.20"), ref(), NOW);
    expect(r.decision).toBe("BLOCK");
    expect(r.blocks).toEqual(["PRICE_GAP_TOO_WIDE"]);
    expect((await verify(r)).code).toBe(0);
  });

  it("refuses a receipt edited to look safe: decision, gap, blocks, quote or hash", async () => {
    const good = buildPriceReceipt(input("1.20"), ref(), NOW);
    const edits: [string, Partial<PriceReceipt>, string][] = [
      ["decision flipped to PASS", { decision: "PASS" }, "decision is PASS"],
      ["gap rewritten", { gap_bps: 10 }, "gap_bps 10 does not recompute"],
      ["blocks emptied", { blocks: [] }, "do not match recomputation"],
      ["quote rewritten", { quote_price_usd: "1.00" }, "does not match recomputed canonical hash"],
      ["hash forged", { receiptSha256: "0".repeat(64) }, "does not match recomputed canonical hash"],
      ["limit widened", { max_gap_bps: 2000 }, "does not match recomputed canonical hash"],
    ];
    for (const [name, patch, expected] of edits) {
      const out = await verify({ ...good, ...patch });
      expect(out.code, name).toBe(1);
      expect(out.stdout, name).toContain(expected);
    }
  });

  it("refuses a receipt with no reference price that claims a PASS", async () => {
    const r = buildPriceReceipt(input("1.00"), ref({ price_usd: null }), NOW);
    expect(r.decision).toBe("BLOCK");
    expect(r.blocks).toEqual(["PRICE_DATA_MISSING"]);
    expect((await verify({ ...r, decision: "PASS", blocks: [] })).code).toBe(1);
  });
});

describe("checkTradePrice on a fake CoinGecko", () => {
  const keyBody = { plan: "Analyst", rate_limit_request_per_minute: 500, monthly_call_credit: 500_000, current_total_monthly_calls: 1000, current_remaining_monthly_calls: 499_000 };
  const env = { COINGECKO_API_KEY: "CG-test-key-0000000000" };
  const fake = (price: string | null, ts: number | null, status = 200) =>
    (async (u: string) => {
      const path = new URL(u).pathname.replace(/^\/api\/v3/, "");
      if (path === "/key") return new Response(JSON.stringify(keyBody), { status: 200 });
      if (path !== `/onchain/simple/networks/solana/token_price/${MINT}`) return new Response("{}", { status: 404 });
      const attrs: Record<string, unknown> = { token_prices: price === null ? {} : { [MINT]: price }, total_reserve_in_usd: { [MINT]: "99999.5" } };
      if (ts !== null) attrs["last_trade_timestamp"] = { [MINT]: String(ts) };
      return new Response(JSON.stringify({ data: { id: "x", type: "simple_token_price", attributes: attrs } }), { status });
    }) as typeof fetch;
  const now = () => new Date(NOW);

  it("returns a verifiable PASS from CoinGecko's price and never sends the key anywhere else", async () => {
    const r = await checkTradePrice(MINT, 1.01, 300, { env, fetchFn: fake("1.00", NOW_S - 20), now });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.receipt.decision).toBe("PASS");
    expect(r.receipt.reserve_usd).toBe("99999.5");
    expect(JSON.stringify(r)).not.toContain(env.COINGECKO_API_KEY);
    expect((await verify(r.receipt)).code).toBe(0);
  });

  it("blocks on a stale price, a wide gap, and an unknown token", async () => {
    const stale = await checkTradePrice(MINT, 1.0, 300, { env, fetchFn: fake("1.00", NOW_S - 3600), now });
    expect(stale.ok && stale.receipt.blocks).toEqual(["PRICE_REFERENCE_STALE"]);
    const wide = await checkTradePrice(MINT, 1.5, 300, { env, fetchFn: fake("1.00", NOW_S), now });
    expect(wide.ok && wide.receipt.blocks).toEqual(["PRICE_GAP_TOO_WIDE"]);
    const unknown = await checkTradePrice(MINT, 1.0, 300, { env, fetchFn: fake(null, null), now });
    expect(unknown.ok && unknown.receipt.blocks).toEqual(["PRICE_DATA_MISSING"]);
    // CoinGecko without a last-trade time (what the live endpoint returns): judged on the gap alone.
    const untimed = await checkTradePrice(MINT, 1.0, 300, { env, fetchFn: fake("1.00", null), now });
    expect(untimed.ok && untimed.receipt.decision).toBe("PASS");
    expect(untimed.ok && untimed.receipt.last_trade_ts).toBeNull();
    // A CoinGecko outage is an error, never a receipt and never a PASS.
    const down = await checkTradePrice(MINT, 1.0, 300, { env, fetchFn: fake("1.00", NOW_S, 500), now });
    expect(down.ok).toBe(false);
    expect(!down.ok && down.status).toBe(502);
  });

  it("rejects bad input before any request and reports a missing key", async () => {
    let calls = 0;
    const counting = (async () => { calls++; return new Response("{}"); }) as typeof fetch;
    expect((await checkTradePrice("nope", 1, 300, { env, fetchFn: counting })).ok).toBe(false);
    expect((await checkTradePrice(MINT, -1, 300, { env, fetchFn: counting })).ok).toBe(false);
    expect((await checkTradePrice(MINT, 1, 5, { env, fetchFn: counting })).ok).toBe(false);
    expect(calls).toBe(0);
    const noKey = await checkTradePrice(MINT, 1, 300, { env: {}, fetchFn: counting });
    expect(!noKey.ok && noKey.status).toBe(503);
  });
});
