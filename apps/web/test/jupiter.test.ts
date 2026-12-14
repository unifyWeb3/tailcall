// The Jupiter quote is derived from raw route amounts, so the tests pin the arithmetic and the
// fallbacks: buy with 1 USDC, sell one whole token when there is no buy route, decimals from the
// mint account (with Jupiter's token list as fallback), and no route or rate limit turned into a
// clear error rather than a made-up number. The derived quote then feeds the unchanged price receipt.
import { describe, expect, it } from "vitest";
import {
  JUPITER_ORDER_ENDPOINT,
  JUPITER_TOKENS_ENDPOINT,
  MAINNET_RPC,
  USDC_MINT,
  jupiterQuote,
  ratioDecimal,
} from "../src/jupiter.js";
import { buildPriceReceipt } from "../src/price.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const NOW = "2026-12-14T04:00:00.000Z";

const mintData = (decimals: number): string => {
  const b = Buffer.alloc(82);
  b[44] = decimals;
  return b.toString("base64");
};
const rpcOk = (decimals: number) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { data: [mintData(decimals)] } } }), { status: 200 });
const orderOk = (outAmount: string, router = "dflow") => new Response(JSON.stringify({ outAmount, router, priceImpactPct: "0.0015" }), { status: 200 });
const status = (code: number, body = "{}") => new Response(body, { status: code });

describe("ratioDecimal", () => {
  it("stays a plain decimal, truncates at the requested places and trims zeros", () => {
    expect(ratioDecimal(100000n, 52925440381n)).toBe("0.000001889450503956");
    expect(ratioDecimal(1889n, 1000000n)).toBe("0.001889");
    expect(ratioDecimal(2n, 1n)).toBe("2");
  });
});

describe("jupiterQuote", () => {
  it("buys with 1 USDC and derives USD per whole token from the raw output", async () => {
    const urls: string[] = [];
    const fetchFn = async (u: string) => {
      urls.push(u);
      if (u === MAINNET_RPC) return rpcOk(5);
      return orderOk("52925440381");
    };
    const r = await jupiterQuote(BONK, { fetchFn, now: () => new Date(NOW) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.side).toBe("buy");
    expect(r.quote.quote_price_usd).toBe("0.000001889450503956");
    expect(r.quote.in_mint).toBe(USDC_MINT);
    expect(r.quote.out_mint).toBe(BONK);
    expect(r.quote.in_amount).toBe("1000000");
    expect(r.quote.router).toBe("dflow");
    expect(r.quote.fetched_at).toBe(NOW);
    expect(r.quote.price_impact_pct).toBeCloseTo(0.0015);
    expect(urls[1]).toContain(`${JUPITER_ORDER_ENDPOINT}?inputMint=${USDC_MINT}&outputMint=${BONK}&amount=1000000`);
  });

  it("falls back to selling one whole token when Jupiter has no buy route", async () => {
    const urls: string[] = [];
    const fetchFn = async (u: string) => {
      urls.push(u);
      if (u === MAINNET_RPC) return rpcOk(5);
      if (u.includes(`inputMint=${USDC_MINT}`)) return status(400, '{"error":"no route"}');
      return orderOk("1889", "okx");
    };
    const r = await jupiterQuote(BONK, { fetchFn });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.side).toBe("sell");
    expect(r.quote.quote_price_usd).toBe("0.001889");
    expect(r.quote.in_amount).toBe("100000");
    expect(r.quote.router).toBe("okx");
  });

  it("reads decimals from Jupiter's token list when the RPC does not answer", async () => {
    const fetchFn = async (u: string) => {
      if (u === MAINNET_RPC) return status(500);
      if (u.startsWith(JUPITER_TOKENS_ENDPOINT)) return new Response(JSON.stringify([{ id: BONK, decimals: 5 }]), { status: 200 });
      return orderOk("52925440381");
    };
    const r = await jupiterQuote(BONK, { fetchFn });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.quote.quote_price_usd).toBe("0.000001889450503956");
  });

  it("refuses USDC, a bad mint, a token with no decimals, and a rate limit", async () => {
    const none = async () => status(500);
    expect(await jupiterQuote(USDC_MINT, { fetchFn: none })).toMatchObject({ ok: false, status: 400 });
    expect(await jupiterQuote("nope", { fetchFn: none })).toMatchObject({ ok: false, status: 400 });

    const noDecimals = async (u: string) => {
      if (u === MAINNET_RPC) return new Response(JSON.stringify({ result: { value: null } }), { status: 200 });
      if (u.startsWith(JUPITER_TOKENS_ENDPOINT)) return new Response("[]", { status: 200 });
      return status(500);
    };
    const nd = await jupiterQuote(BONK, { fetchFn: noDecimals });
    expect(nd.ok).toBe(false);
    if (!nd.ok) expect(nd.error).toContain("decimals");

    const limited = async (u: string) => (u === MAINNET_RPC ? rpcOk(5) : status(429));
    const lim = await jupiterQuote(BONK, { fetchFn: limited });
    expect(lim).toMatchObject({ ok: false, status: 503 });
    if (!lim.ok) expect(lim.error).toContain("rate limiting");
  });

  it("a derived quote feeds the unchanged price receipt", async () => {
    const fetchFn = async (u: string) => (u === MAINNET_RPC ? rpcOk(5) : orderOk("52925440381"));
    const r = await jupiterQuote(BONK, { fetchFn, now: () => new Date(NOW) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const receipt = buildPriceReceipt(
      { token: BONK, quote_price_usd: r.quote.quote_price_usd, max_gap_bps: 300 },
      { price_usd: "0.00000190", reserve_usd: "250000", last_trade_ts: Math.floor(Date.parse(NOW) / 1000) - 10, fetched_at: NOW },
      NOW,
    );
    expect(receipt.gap_bps).toBe(56);
    expect(receipt.decision).toBe("PASS");
  });
});
