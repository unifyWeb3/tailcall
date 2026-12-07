# Claim template registry

A sealed call carries up to 8 claim template ids (docs/HASHING.md section 4, bytes 90-98). Each
verified claim on a call names exactly one feature (the analyst prompt requires it, and the
verifier rejects a claim whose feature does not exist). Its template id is that feature's row
below. A call's ids are the sorted, de-duplicated ids of the claims that passed verification on
the evidence the call was decided on (D80). Probe calls (constant forecaster) and any call without
claims carry an empty list.

Rules:
- **Append-only.** A row never changes and an id is never reused. A new feature gets the next
  id, added here and in `packages/core/src/claims.ts` in the same commit.
- The ids are ours. They say which kind of fact a call relied on, never the fact's value; no
  Coingecko value or hash is in a sealed call.
- `packages/core/test/claims.test.ts` checks that this table equals the code, that every feature
  the featurizer can produce has an id, and pins the hash of rows 1-42 (registry v1, frozen
  2026-12-07), so an edit to an existing row fails the build.

Feature definitions (evidence, pointer or formula, unit) are in `packages/agent/src/featurizer.ts`.

<!-- registry:begin -->
| id | feature |
|---|---|
| 1 | `reserve_usd` |
| 2 | `quote_liquidity_usd` |
| 3 | `base_liquidity_usd` |
| 4 | `price_usd` |
| 5 | `pool_created_at` |
| 6 | `locked_liquidity_pct` |
| 7 | `price_change_m5_pct` |
| 8 | `price_change_h1_pct` |
| 9 | `price_change_h6_pct` |
| 10 | `price_change_h24_pct` |
| 11 | `volume_m5_usd` |
| 12 | `volume_h1_usd` |
| 13 | `volume_h6_usd` |
| 14 | `volume_h24_usd` |
| 15 | `h1_buys` |
| 16 | `h1_sells` |
| 17 | `h1_buyers` |
| 18 | `h1_sellers` |
| 19 | `h24_buys` |
| 20 | `h24_sells` |
| 21 | `dex` |
| 22 | `gt_score` |
| 23 | `holders_count` |
| 24 | `top10_holders_pct` |
| 25 | `mint_authority` |
| 26 | `freeze_authority` |
| 27 | `is_honeypot` |
| 28 | `age_minutes` |
| 29 | `h1_buyers_plus_sellers` |
| 30 | `candles_last_60m` |
| 31 | `low_60m_over_last_close` |
| 32 | `minutes_since_last_candle` |
| 33 | `largest_holder_pct_ex_pool` |
| 34 | `top10_pct_ex_pool` |
| 35 | `trades_1h_buys` |
| 36 | `trades_1h_sells` |
| 37 | `trades_1h_buy_usd` |
| 38 | `trades_1h_sell_usd` |
| 39 | `lp_1h_adds` |
| 40 | `lp_1h_removes` |
| 41 | `lp_1h_removed_usd` |
| 42 | `low_24h_over_last_close` |
<!-- registry:end -->
