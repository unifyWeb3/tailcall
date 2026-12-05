# Tailcall

Powered by Coingecko API (https://www.coingecko.com/en/api/). On-chain data provided by
GeckoTerminal (https://www.geckoterminal.com). Tailcall is an independent project, not affiliated
with or endorsed by Coingecko.

Work in progress. This README so far holds only the data and terms section; the rest comes at M7.

## Data and terms

This section states what Tailcall stores, shows and publishes, so the Coingecko team can judge
the grey areas quickly. Terms basis: docs/TERMS.md (API Terms of 5 Sept 2025 and the team's input
of 2026-12-05). One Coingecko key, used only by this project's worker.

### What we fetch

Only Solana on-chain endpoints under `/onchain/networks/solana/` (pool lists, pool detail,
token info, top holders, trades, OHLCV, liquidity events) and `/key` for our own credit usage.

### What we store, where, and for how long

| Item | Contains Coingecko data | Where | Kept |
|---|---|---|---|
| Raw API responses | yes | `data/evidence/`, gzip + AES-256-GCM, file names are HMACs | purged after 24 h (`pnpm purge`; every worker tick also purges) |
| Cards (features, claims, token name and symbol) | yes, derived | local SQLite `data/tailcall.db`, table `cards` | content nulled after 24 h; status row kept |
| LLM prompts and answers | yes, derived (feature values) | SQLite `llm_log` | content nulled after 24 h; latency and error kept |
| Watchlist (scouted pool addresses, creation times) | yes | SQLite `watchlist` | deleted after 24 h |
| LP event keys (for de-duplication) | yes | SQLite `lp_events_seen` | deleted after 24 h |
| Shadow calls: pool address, rule, times, our p, outcome | our output, plus an outcome resolved from Coingecko data | SQLite `shadow_calls` | kept |
| Aggregates: base rates, void codes, per-DEX add/remove counts, credits used | counts derived from Coingecko data | SQLite | kept |

Nothing in `data/` is committed to git.

### What we show

- Cards, and later the UI (M5/M6), show Coingecko values only as displayed values next to
  "Powered by Coingecko". The evidence drawer shows a value only while the 24 h cache holds it;
  afterwards it says the evidence expired under the terms.
- Token names and symbols are shown as plain text after stripping control characters, and are
  never sent to a model.

### What we publish

| Where | What | Coingecko data |
|---|---|---|
| git (this repository) | code, docs, synthetic sample cards (`docs/samples/`, made-up numbers) | none |
| `ledger/` (git) | our key fingerprint; our own shadow analyst outputs (`shadow-spread.json`: rule, times, p, the runs' p, spread, outcome; no pool or token); later our sealed calls, resolution parameters (endpoint template, pool address, window) and outcomes | no payloads, no values, no hashes of them; outcomes are resolved from Coingecko data |
| Solana devnet | a commitment over our own call bytes; evidence-hash fields written as zeros (`PUBLISH_EVIDENCE_HASHES=false`) | none |
| Paid API (M6) | our own call and outcome only: ids, rule, pool address, times, our p and gate bits after payment, commitment, status, outcome, attribution field and header | never a Coingecko field; never proxies a request to Coingecko (`packages/core/src/paidApi.ts`, tested) |
| `pnpm recheck` | lets anyone re-derive an outcome with their own Coingecko key; stores nothing | uses the user's own key |

### Grey areas for the team to rule on

1. **Hashes of responses.** May we publish SHA-256 hashes or a Merkle root of API responses
   (not the responses) to prove what the agent saw? Asked; not answered. Default: off.
2. **Sending derived values to an LLM provider.** Feature values computed from Coingecko data
   (for example reserve in USD, candle ratios) are sent to a third-party LLM endpoint to write the
   forecast. Raw payloads are not sent. Token names are not sent.
3. **Outcomes and pool addresses in public.** Our published outcomes (YES/NO per call) are
   resolved from Coingecko candle and liquidity-event data, and the pool address of each call is
   public. No Coingecko value is published with them.
4. **Aggregates.** Outcome base rates and per-DEX add/remove event counts are published in the
   docs as counts.
5. **Spelling of the attribution.** The team wrote "Powered by CoinGecko"; our string follows the
   API Terms: "Powered by Coingecko API".

Until the team rules, the stricter reading applies.
