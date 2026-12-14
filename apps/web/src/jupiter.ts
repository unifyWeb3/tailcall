// A live Jupiter quote for the trade price check (D97). The caller does not have to trust a price it
// computed itself: Tailcall asks Jupiter's aggregator for a route, derives the USD price of one token
// from the route's raw amounts, and then runs the same CoinGecko price check on that number. The
// derived quote is returned beside the receipt, never inside it, so the receipt format and the
// offline verifier are unchanged.
//
// Quotes are sized so the route is real but the impact is small: buy with 1 USDC, and only fall back
// to selling one whole token when no buy route exists. USDC must be one side, because that is the leg
// that turns a raw amount into dollars. Decimals come from the mint account on Solana mainnet RPC,
// with Jupiter's token list as a fallback. Data by Jupiter; the reference price is CoinGecko's.
import { POOL_RE } from "./common.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUPITER_ORDER_ENDPOINT = "https://api.jup.ag/swap/v2/order";
export const JUPITER_TOKENS_ENDPOINT = "https://lite-api.jup.ag/tokens/v2/search";
export const MAINNET_RPC = "https://api.mainnet-beta.solana.com";
const USDC_DECIMALS = 6;
const BUY_USDC_RAW = 1_000_000n;

export interface JupiterDeps {
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  /** Mainnet RPC used only to read the mint's decimals. */
  readonly rpcUrl?: string;
}

export interface JupiterQuote {
  readonly source: "jupiter";
  readonly endpoint: string;
  /** buy = USDC in, token out; sell = token in, USDC out. */
  readonly side: "buy" | "sell";
  readonly fetched_at: string;
  readonly router: string | null;
  readonly in_mint: string;
  readonly out_mint: string;
  readonly in_amount: string;
  readonly out_amount: string;
  readonly price_impact_pct: number | null;
  readonly quote_price_usd: string;
}

export type JupiterResult = { readonly ok: true; readonly quote: JupiterQuote } | { readonly ok: false; readonly status: number; readonly error: string };

interface Order {
  readonly outAmount: string;
  readonly router: string | null;
  readonly priceImpactPct: string | null;
}

const fetchOf = (deps: JupiterDeps): ((url: string, init?: RequestInit) => Promise<Response>) =>
  deps.fetchFn ?? ((url, init) => fetch(url, init));

/** A plain decimal string with at most `places` places, no exponent notation, trailing zeros trimmed. */
export function ratioDecimal(numerator: bigint, denominator: bigint, places = 18): string {
  const scale = 10n ** BigInt(places);
  const q = (numerator * scale) / denominator;
  const padded = q.toString().padStart(places + 1, "0");
  const whole = padded.slice(0, -places);
  const frac = padded.slice(-places).replace(/0+$/, "");
  return frac === "" ? whole : `${whole}.${frac}`;
}

/** Mint decimals from the SPL mint account: byte 44 of the 82-byte account data. */
async function rpcDecimals(mint: string, deps: JupiterDeps, fetchFn: ReturnType<typeof fetchOf>): Promise<number | null> {
  try {
    const res = await fetchFn(deps.rpcUrl ?? MAINNET_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "base64" }] }),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: { value?: { data?: string[] } } };
    const b64 = body.result?.value?.data?.[0];
    if (typeof b64 !== "string") return null;
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length < 82) return null;
    const decimals = bytes[44];
    return decimals !== undefined && decimals >= 0 && decimals <= 18 ? decimals : null;
  } catch {
    return null;
  }
}

/** Fallback for a slow public RPC: Jupiter's own token list carries the mint's decimals. */
async function jupiterDecimals(mint: string, deps: JupiterDeps, fetchFn: ReturnType<typeof fetchOf>): Promise<number | null> {
  try {
    const res = await fetchFn(`${JUPITER_TOKENS_ENDPOINT}?query=${encodeURIComponent(mint)}`, {
      headers: { accept: "application/json" },
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (!res.ok) return null;
    const list = (await res.json()) as { id?: string; decimals?: number }[];
    if (!Array.isArray(list)) return null;
    const hit = list.find((t) => t.id === mint);
    return typeof hit?.decimals === "number" && Number.isInteger(hit.decimals) && hit.decimals >= 0 && hit.decimals <= 18 ? hit.decimals : null;
  } catch {
    return null;
  }
}

async function order(
  inputMint: string,
  outputMint: string,
  amount: bigint,
  deps: JupiterDeps,
  fetchFn: ReturnType<typeof fetchOf>,
): Promise<{ ok: true; order: Order } | { ok: false; status: number; error: string; noRoute: boolean }> {
  const url = `${JUPITER_ORDER_ENDPOINT}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount.toString()}`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: "application/json" }, ...(deps.signal ? { signal: deps.signal } : {}) });
  } catch {
    return { ok: false, status: 502, error: "The Jupiter quote did not answer. Try again.", noRoute: false };
  }
  if (res.status === 429) return { ok: false, status: 503, error: "Jupiter is rate limiting the quote. Try again in a few seconds.", noRoute: false };
  if (!res.ok) {
    const noRoute = res.status === 400;
    return { ok: false, status: 502, error: noRoute ? "Jupiter returned no route for this token right now." : `Jupiter returned no quote (HTTP ${res.status}).`, noRoute };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: 502, error: "Jupiter returned a quote that could not be read.", noRoute: false };
  }
  const d = (body ?? {}) as { outAmount?: unknown; router?: unknown; priceImpactPct?: unknown };
  if (typeof d.outAmount !== "string" || !/^\d+$/.test(d.outAmount) || d.outAmount === "0") {
    return { ok: false, status: 502, error: "Jupiter returned no route for this token right now.", noRoute: true };
  }
  return {
    ok: true,
    order: {
      outAmount: d.outAmount,
      router: typeof d.router === "string" ? d.router : null,
      priceImpactPct: typeof d.priceImpactPct === "string" ? d.priceImpactPct : null,
    },
  };
}

/**
 * Derive the USD price of one token from a live Jupiter route. USDC on one side only; buy first with
 * 1 USDC, and if there is no buy route, sell one whole token (then 1,000) so the USDC leg still
 * prices it. A quote below 1e-18 is treated as no route rather than rounded to zero.
 */
export async function jupiterQuote(token: string, deps: JupiterDeps = {}): Promise<JupiterResult> {
  if (!POOL_RE.test(token)) return { ok: false, status: 400, error: "token must be a Solana token mint address." };
  if (token === USDC_MINT) return { ok: false, status: 400, error: "The token is USDC. A USDC quote is one dollar by definition." };
  const fetchFn = fetchOf(deps);
  const decimals = (await rpcDecimals(token, deps, fetchFn)) ?? (await jupiterDecimals(token, deps, fetchFn));
  if (decimals === null) return { ok: false, status: 502, error: "Could not read the token's decimals from Solana, so the quote cannot be priced." };
  const at = (deps.now ?? (() => new Date()))().toISOString();

  const buy = await order(USDC_MINT, token, BUY_USDC_RAW, deps, fetchFn);
  if (!buy.ok && !buy.noRoute) return buy;
  if (buy.ok) {
    // 1 USDC in, so USD per whole token = 10^decimals / outAmount.
    const quote_price_usd = ratioDecimal(10n ** BigInt(decimals), BigInt(buy.order.outAmount));
    if (quote_price_usd === "0") return { ok: false, status: 502, error: "The Jupiter route implies a price too small to record." };
    return {
      ok: true,
      quote: {
        source: "jupiter",
        endpoint: JUPITER_ORDER_ENDPOINT,
        side: "buy",
        fetched_at: at,
        router: buy.order.router,
        in_mint: USDC_MINT,
        out_mint: token,
        in_amount: BUY_USDC_RAW.toString(),
        out_amount: buy.order.outAmount,
        price_impact_pct: buy.order.priceImpactPct === null ? null : Number(buy.order.priceImpactPct),
        quote_price_usd,
      },
    };
  }

  // No buy route: sell one whole token, then 1,000, until the USDC leg is big enough to price.
  const one = 10n ** BigInt(decimals);
  for (const whole of [1n, 1_000n]) {
    const sell = await order(token, USDC_MINT, one * whole, deps, fetchFn);
    if (!sell.ok) {
      if (!sell.noRoute) return sell;
      continue;
    }
    const out = BigInt(sell.order.outAmount);
    // outAmount is raw USDC (6 decimals); divide by the tokens sold to get USD per whole token.
    const quote_price_usd = ratioDecimal(out, whole * 1_000_000n);
    if (quote_price_usd === "0") continue;
    return {
      ok: true,
      quote: {
        source: "jupiter",
        endpoint: JUPITER_ORDER_ENDPOINT,
        side: "sell",
        fetched_at: at,
        router: sell.order.router,
        in_mint: token,
        out_mint: USDC_MINT,
        in_amount: (one * whole).toString(),
        out_amount: sell.order.outAmount,
        price_impact_pct: sell.order.priceImpactPct === null ? null : Number(sell.order.priceImpactPct),
        quote_price_usd,
      },
    };
  }
  return { ok: false, status: 502, error: "Jupiter returned no route between this token and USDC right now." };
}
