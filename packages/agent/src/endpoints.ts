// The read-only endpoint allowlist: the base set every candidate gets, and the extras the planner
// may ask for. Code builds every parameter from the candidate's own addresses; the planner only
// names an entry. Each entry has its schema check (zod plus invariants).
import { checkLiquidityEvents, checkOhlcv, checkPoolDetail, checkTokenInfo, checkTopHolders, checkTrades, type Checked } from "@tailcall/data";

const N = "/onchain/networks/solana";

export interface Target {
  readonly pool: string;
  readonly baseToken: string;
}

export interface EndpointSpec {
  readonly endpoint: string;
  readonly params: (t: Target) => Record<string, string>;
  readonly check: (body: Uint8Array, t: Target, fetchedAtMs: number) => Checked<unknown>;
  readonly describe: string;
}

export const BASE_ENDPOINTS = {
  pool_detail: {
    endpoint: `${N}/pools/{address}`,
    params: (t) => ({ address: t.pool, include_composition: "true" }),
    check: (b, t, at) => checkPoolDetail(b, t.pool, at),
    describe: "pool reserve, composition, price change, volume and transaction counts",
  },
  token_info: {
    endpoint: `${N}/tokens/{address}/info`,
    params: (t) => ({ address: t.baseToken }),
    check: (b, t) => checkTokenInfo(b, t.baseToken),
    describe: "base token score, holder count and concentration, mint and freeze authority",
  },
  ohlcv_minute: {
    endpoint: `${N}/pools/{address}/ohlcv/minute`,
    params: (t) => ({ address: t.pool, aggregate: "1", limit: "90", currency: "usd", token: "base" }),
    check: (b) => checkOhlcv(b, 60),
    describe: "last 90 one-minute candles (needed for the NO_CRASH reference candle)",
  },
} as const satisfies Record<string, EndpointSpec>;

export const EXTRA_ENDPOINTS = {
  top_holders: {
    endpoint: `${N}/tokens/{address}/top_holders`,
    params: (t) => ({ address: t.baseToken, holders: "20" }),
    check: (b) => checkTopHolders(b),
    describe: "the 20 largest holders of the base token and their share",
  },
  recent_trades: {
    endpoint: `${N}/pools/{address}/trades`,
    params: (t) => ({ address: t.pool }),
    check: (b) => checkTrades(b),
    describe: "the latest trades in the pool (buy or sell, USD size, time)",
  },
  liquidity_events: {
    endpoint: `${N}/pools/{address}/liquidity_events`,
    params: (t) => ({ address: t.pool, per_page: "50" }),
    check: (b) => checkLiquidityEvents(b),
    describe: "the latest 50 liquidity adds and removes in the pool",
  },
  ohlcv_5m: {
    endpoint: `${N}/pools/{address}/ohlcv/minute`,
    params: (t) => ({ address: t.pool, aggregate: "5", limit: "288", currency: "usd", token: "base" }),
    check: (b) => checkOhlcv(b, 300),
    describe: "24 hours of five-minute candles",
  },
} as const satisfies Record<string, EndpointSpec>;

export type BaseName = keyof typeof BASE_ENDPOINTS;
export type ExtraName = keyof typeof EXTRA_ENDPOINTS;
export type EvidenceName = BaseName | ExtraName;
export const EXTRA_NAMES = Object.keys(EXTRA_ENDPOINTS) as ExtraName[];
export const BASE_NAMES = Object.keys(BASE_ENDPOINTS) as BaseName[];

export function specOf(name: EvidenceName): EndpointSpec {
  return name in BASE_ENDPOINTS ? BASE_ENDPOINTS[name as BaseName] : EXTRA_ENDPOINTS[name as ExtraName];
}

/** Planner bound (section 7.1): at most this many extra fetches per candidate. */
export const PLANNER_MAX_EXTRAS = 6;
