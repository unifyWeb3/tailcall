// Claim template registry (D80; docs/CLAIM_REGISTRY.md). A verified claim names one feature; its
// template id is that feature's row here, and a sealed call carries the sorted ids of its verified
// claims (docs/HASHING.md section 4, bytes 90-98). Append-only: an existing row never changes and
// an id is never reused; a new feature gets the next id. The ids are ours; no Coingecko value is
// in them.

export interface ClaimTemplate {
  readonly id: number;
  readonly feature: string;
}

export const CLAIM_TEMPLATES: readonly ClaimTemplate[] = [
  { id: 1, feature: "reserve_usd" },
  { id: 2, feature: "quote_liquidity_usd" },
  { id: 3, feature: "base_liquidity_usd" },
  { id: 4, feature: "price_usd" },
  { id: 5, feature: "pool_created_at" },
  { id: 6, feature: "locked_liquidity_pct" },
  { id: 7, feature: "price_change_m5_pct" },
  { id: 8, feature: "price_change_h1_pct" },
  { id: 9, feature: "price_change_h6_pct" },
  { id: 10, feature: "price_change_h24_pct" },
  { id: 11, feature: "volume_m5_usd" },
  { id: 12, feature: "volume_h1_usd" },
  { id: 13, feature: "volume_h6_usd" },
  { id: 14, feature: "volume_h24_usd" },
  { id: 15, feature: "h1_buys" },
  { id: 16, feature: "h1_sells" },
  { id: 17, feature: "h1_buyers" },
  { id: 18, feature: "h1_sellers" },
  { id: 19, feature: "h24_buys" },
  { id: 20, feature: "h24_sells" },
  { id: 21, feature: "dex" },
  { id: 22, feature: "gt_score" },
  { id: 23, feature: "holders_count" },
  { id: 24, feature: "top10_holders_pct" },
  { id: 25, feature: "mint_authority" },
  { id: 26, feature: "freeze_authority" },
  { id: 27, feature: "is_honeypot" },
  { id: 28, feature: "age_minutes" },
  { id: 29, feature: "h1_buyers_plus_sellers" },
  { id: 30, feature: "candles_last_60m" },
  { id: 31, feature: "low_60m_over_last_close" },
  { id: 32, feature: "minutes_since_last_candle" },
  { id: 33, feature: "largest_holder_pct_ex_pool" },
  { id: 34, feature: "top10_pct_ex_pool" },
  { id: 35, feature: "trades_1h_buys" },
  { id: 36, feature: "trades_1h_sells" },
  { id: 37, feature: "trades_1h_buy_usd" },
  { id: 38, feature: "trades_1h_sell_usd" },
  { id: 39, feature: "lp_1h_adds" },
  { id: 40, feature: "lp_1h_removes" },
  { id: 41, feature: "lp_1h_removed_usd" },
  { id: 42, feature: "low_24h_over_last_close" },
];

/** Registry v1 (ids 1-42), frozen 2026-12-07: a test pins its hash, so an edit to a row fails. */
export const CLAIM_REGISTRY_V1_COUNT = 42;

export class ClaimRegistryError extends Error {
  override name = "ClaimRegistryError";
}

const BY_FEATURE = new Map(CLAIM_TEMPLATES.map((t) => [t.feature, t.id]));

/** Sorted, de-duplicated template ids of the named features. An unregistered feature throws. */
export function claimIdsOf(features: readonly string[]): number[] {
  const ids = new Set<number>();
  for (const f of features) {
    const id = BY_FEATURE.get(f);
    if (id === undefined) throw new ClaimRegistryError(`feature ${f} has no claim template id (add it to docs/CLAIM_REGISTRY.md and CLAIM_TEMPLATES)`);
    ids.add(id);
  }
  const out = [...ids].sort((a, b) => a - b);
  if (out.length > 8) throw new ClaimRegistryError(`${out.length} distinct claim templates; a call holds at most 8`);
  return out;
}
