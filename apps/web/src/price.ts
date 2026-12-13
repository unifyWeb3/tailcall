// Trade price check (D92): is the price an agent was quoted for a swap close to CoinGecko's price for
// the token? The reference is CoinGecko's on-chain simple token price
// (/onchain/simple/networks/solana/token_price/{addresses}: GeckoTerminal's best-pool price, with the
// total reserve and, when CoinGecko reports it, the time of the last trade). The check BLOCKs when the
// gap is wider than the caller's limit, when CoinGecko reports a last trade older than STALE_SECS, or
// when there is no reference price: missing data never passes. The live endpoint does not always
// return last_trade_timestamp (observed 2026-12-13), so an absent time is not treated as stale; the
// receipt then records our own fetch time instead and `last_trade_ts` is null. The rules are mirrored in apps/web/public/verify-core.js, which recomputes
// the gap, the blocks, the decision and the hash from the receipt alone.
import { sha256Hex, utf8 } from "@tailcall/core";
import { checkSimpleTokenPrice, SIMPLE_TOKEN_PRICE_ENDPOINT, type openRuntime } from "@tailcall/data";

export const DEFAULT_MAX_GAP_BPS = 300;
export const MIN_MAX_GAP_BPS = 10;
export const MAX_MAX_GAP_BPS = 2000;
/** A reference whose last trade is older than this is not a market price any more. */
export const STALE_SECS = 900;
export const PRICE_ENDPOINT = SIMPLE_TOKEN_PRICE_ENDPOINT;

export type PriceBlock = "PRICE_GAP_TOO_WIDE" | "PRICE_REFERENCE_STALE" | "PRICE_DATA_MISSING";

export interface PriceReference {
  readonly price_usd: string | null;
  readonly reserve_usd: string | null;
  readonly last_trade_ts: number | null;
  readonly fetched_at: string;
}

export interface PriceReceipt {
  readonly kind: "price_check";
  readonly token: string;
  readonly network: "solana";
  readonly quote_price_usd: string;
  readonly reference_price_usd: string | null;
  readonly reserve_usd: string | null;
  readonly last_trade_ts: number | null;
  readonly max_gap_bps: number;
  readonly gap_bps: number | null;
  readonly direction: "quote_above_market" | "quote_below_market" | "equal" | null;
  readonly blocks: readonly PriceBlock[];
  readonly decision: "PASS" | "BLOCK";
  readonly checkedAt: string;
  readonly source: { readonly endpoint: string; readonly fetched_at: string };
  readonly receiptSha256: string;
}

const positive = (s: string | null): number | null => {
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Gap between a quote and the reference in whole basis points, relative to the reference. */
export function gapBps(quote: string, reference: string | null): number | null {
  const q = positive(quote);
  const r = positive(reference);
  if (q === null || r === null) return null;
  return Math.round((Math.abs(q - r) / r) * 10_000);
}

export function priceBlocks(f: { quote: string; reference: string | null; lastTradeTs: number | null; maxGapBps: number; checkedAt: string }): PriceBlock[] {
  const out: PriceBlock[] = [];
  const gap = gapBps(f.quote, f.reference);
  if (gap === null) {
    out.push("PRICE_DATA_MISSING");
    return out;
  }
  if (gap > f.maxGapBps) out.push("PRICE_GAP_TOO_WIDE");
  const at = Math.floor(Date.parse(f.checkedAt) / 1000);
  // Enforced only when CoinGecko reports the time of the last trade.
  if (f.lastTradeTs !== null && Number.isFinite(at) && at - f.lastTradeTs > STALE_SECS) out.push("PRICE_REFERENCE_STALE");
  return out;
}

export function priceCanonical(r: Pick<PriceReceipt, "token" | "quote_price_usd" | "reference_price_usd" | "reserve_usd" | "last_trade_ts" | "max_gap_bps" | "checkedAt">): string {
  return JSON.stringify({
    v: 1,
    kind: "price_check",
    token: r.token,
    quote: r.quote_price_usd,
    reference: r.reference_price_usd,
    reserve: r.reserve_usd,
    last_trade_ts: r.last_trade_ts,
    max_gap_bps: r.max_gap_bps,
    checkedAt: r.checkedAt,
  });
}

export function buildPriceReceipt(input: { token: string; quote_price_usd: string; max_gap_bps: number }, ref: PriceReference, checkedAt: string): PriceReceipt {
  const gap = gapBps(input.quote_price_usd, ref.price_usd);
  const q = Number(input.quote_price_usd);
  const r = positive(ref.price_usd);
  const blocks = priceBlocks({ quote: input.quote_price_usd, reference: ref.price_usd, lastTradeTs: ref.last_trade_ts, maxGapBps: input.max_gap_bps, checkedAt });
  const core = { token: input.token, quote_price_usd: input.quote_price_usd, reference_price_usd: ref.price_usd, reserve_usd: ref.reserve_usd, last_trade_ts: ref.last_trade_ts, max_gap_bps: input.max_gap_bps, checkedAt };
  return {
    kind: "price_check",
    token: input.token,
    network: "solana",
    quote_price_usd: input.quote_price_usd,
    reference_price_usd: ref.price_usd,
    reserve_usd: ref.reserve_usd,
    last_trade_ts: ref.last_trade_ts,
    max_gap_bps: input.max_gap_bps,
    gap_bps: gap,
    direction: r === null ? null : q > r ? "quote_above_market" : q < r ? "quote_below_market" : "equal",
    blocks,
    decision: blocks.length === 0 ? "PASS" : "BLOCK",
    checkedAt,
    source: { endpoint: PRICE_ENDPOINT, fetched_at: ref.fetched_at },
    receiptSha256: sha256Hex(utf8(priceCanonical(core))),
  };
}

/** Validates the caller's numbers; returns the canonical strings or a reason. */
export function parsePriceInput(quote: unknown, maxGap: unknown): { ok: true; quote_price_usd: string; max_gap_bps: number } | { ok: false; error: string } {
  const q = typeof quote === "number" ? quote : typeof quote === "string" && quote.trim() !== "" ? Number(quote) : NaN;
  if (!Number.isFinite(q) || q <= 0 || q > 1e12) return { ok: false, error: "quote_price_usd must be a positive number (USD per one token)." };
  const m = maxGap === undefined || maxGap === null || maxGap === "" ? DEFAULT_MAX_GAP_BPS : typeof maxGap === "number" ? maxGap : Number(maxGap);
  if (!Number.isInteger(m) || m < MIN_MAX_GAP_BPS || m > MAX_MAX_GAP_BPS) return { ok: false, error: `max_gap_bps must be a whole number from ${MIN_MAX_GAP_BPS} to ${MAX_MAX_GAP_BPS}.` };
  return { ok: true, quote_price_usd: String(q), max_gap_bps: m };
}

type Client = ReturnType<typeof openRuntime>["client"];

/** One read of CoinGecko's token price. A missing or malformed answer is a reference with nulls, never a guess. */
export async function fetchReference(client: Client, token: string, signal?: AbortSignal): Promise<PriceReference> {
  const res = await client.get(
    PRICE_ENDPOINT,
    { addresses: token, include_total_reserve_in_usd: "true", include_24hr_vol: "true" },
    signal ? { signal, headroomExempt: true } : { headroomExempt: true },
  );
  const fetched_at = new Date(res.fetchedAtMs).toISOString();
  if (res.status !== 200) return { price_usd: null, reserve_usd: null, last_trade_ts: null, fetched_at };
  const checked = checkSimpleTokenPrice(res.body);
  if (!checked.ok) return { price_usd: null, reserve_usd: null, last_trade_ts: null, fetched_at };
  const a = checked.value.data.attributes;
  const ts = a.last_trade_timestamp?.[token];
  return {
    price_usd: a.token_prices[token] ?? null,
    reserve_usd: a.total_reserve_in_usd?.[token] ?? null,
    last_trade_ts: ts === null || ts === undefined ? null : Number(ts),
    fetched_at,
  };
}
