# Tailcall

Powered by CoinGecko (https://www.coingecko.com/en/api/). On-chain data provided by
GeckoTerminal (https://www.geckoterminal.com). Tailcall is an independent project, not affiliated
with or endorsed by CoinGecko.

Work in progress. This README so far holds the data and terms section, the lineage and the licence;
the rest comes at M7.

## Data and terms

This section states what Tailcall stores, shows and publishes, so the Coingecko team can judge
the grey areas quickly. Terms basis: docs/TERMS.md (API Terms of 5 Sept 2025 and the team's input
of 2026-12-05). One Coingecko key, used only by this project's worker.

### What we fetch

Only Solana on-chain endpoints under `/onchain/networks/solana/` (pool lists, pool detail,
token info, top holders, trades, OHLCV, liquidity events) and `/key` for our own credit usage. The
client refuses any other endpoint before sending.

### What we store, where, and for how long

| Item | Contains Coingecko data | Where | Kept |
|---|---|---|---|
| Raw API responses | yes | `data/evidence/`, gzip + AES-256-GCM, file names are HMACs | purged after 24 h (`pnpm purge`; every worker tick also purges) |
| Cards (features, claims, token name and symbol) | yes, derived | local SQLite `data/tailcall.db`, table `cards` | content nulled after 24 h; status row kept |
| LLM prompts and answers | yes, derived (feature values) | SQLite `llm_log` | content nulled after 24 h; latency and error kept |
| Watchlist (scouted pool addresses, creation times) | yes | SQLite `watchlist` | deleted after 24 h |
| LP event keys (for de-duplication) | yes | SQLite `lp_events_seen` | deleted after 24 h |
| Shadow calls: pool address, rule, times, our p, outcome | our output, plus an outcome resolved from Coingecko data | SQLite `shadow_calls` | kept |
| Aggregates: base rates, void codes, per-DEX add/remove counts, scout funnel counts (pools checked and why they did not qualify; no pool id), credits used | counts derived from Coingecko data | SQLite | kept |

The probe shadow (constant forecaster, D67) keeps the same items in `data/probe/`, and the live
worker in `data/live/` (`data/rehearsal/` for the devnet rehearsal), all under the same purge. Data reports (`pnpm data:report`, aggregates only) go to `data/reports/`. Nothing in `data/`
is committed to git.

### What we show

- Cards, and later the UI (M5/M6), show Coingecko values only as displayed values next to
  "Powered by CoinGecko". The evidence drawer shows a value only while the 24 h cache holds it;
  afterwards it says the evidence expired under the terms.
- Token names and symbols are shown as plain text after stripping control characters, and are
  never sent to a model.

### What we publish

| Where | What | Coingecko data |
|---|---|---|
| git (this repository) | code, docs, synthetic sample cards (`docs/samples/`, made-up numbers) | none |
| `ledger/` (git) | our key fingerprint; our own shadow analyst outputs (`shadow-spread.json`: rule, times, the model, the raw p, the base rate B1 and the p after calibration, the runs' p, spread, outcome; no pool or token); later our sealed calls, resolution parameters (endpoint template, pool address, window) and outcomes | no payloads, no values, no hashes of them; outcomes are resolved from Coingecko data |
| Solana devnet | a commitment over our own call bytes; evidence-hash fields written as zeros (`PUBLISH_EVIDENCE_HASHES=false`) | none |
| Paid API (M6) | our own call and outcome only: ids, rule, pool address, times, our p and gate bits after payment, commitment, status, outcome, attribution field and header | never a Coingecko field; never proxies a request to Coingecko (`packages/core/src/paidApi.ts`, tested) |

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

Until the team rules, the stricter reading applies.

## Check it yourself

No key and no funds are needed for the first two.

- `pnpm verify [--ledger <dir>] [--agent <authority>]` reads the program's upgrade authority, then
  checks every call record in `<dir>/calls` against its Call account on devnet. It derives the call
  id again, recomputes the commitment from the revealed call bytes and salt, and compares p, the
  rule, the window, `committed_ts ≤ t0`, the status and the outcome. It checks that
  `calls_committed` equals the number of Call accounts. Last, it recomputes `results.json` at that
  file's own `as_of` and compares it byte for byte, along with `results.sha256`.
- `pnpm results` writes `results.json` from chain state: Brier scores against the B0 and B1
  baselines, BSS with a seeded bootstrap interval, `w = n / (n + 20)` and `bss_shrunk` beside it,
  and the claim statuses.
- `pnpm recheck <call_id>` re-derives one outcome with your own Coingecko key and compares it with
  the on-chain outcome. It keeps no payload: a temporary directory under a throwaway key, deleted
  on exit. Without a key it prints `SKIPPED (no key)` and exits 3. `--keyless` covers
  `NO_CRASH_1H` only.

## Lineage

Draft, 2026-12-05. Tailcall was started on 2026-12-04 in a new repository. No file or code was
copied from earlier projects: they gave us patterns, which we rewrote from scratch for Solana and
the CoinGecko API. Each pattern we took, and where it lives here:

| Source | Pattern | In Tailcall |
|---|---|---|
| [commit-reveal-coordination](https://github.com/neromtoobad/commit-reveal-coordination) (Solidity, Pharos testnet) | Commit a hash of a hidden value, reveal it later, and let a contract check that the two match. The committer's address is part of the hash, so a copied commitment cannot be claimed by someone else | Sender-bound commitments over our own call bytes (docs/HASHING.md section 5), checked on chain by our Anchor program `programs/tailcall` (docs/HASHING.md section 10), on Solana devnet as `3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB` |
| [scrutineer](https://github.com/winsznx/scrutineer) (Python LLM benchmark) | A claim ledger committed before any data, with falsifiers and dated status lines. Honest "failed" results. A decision log. A one-command check that recomputes the results | docs/CLAIM_LEDGER.md and its dated addenda, "not evaluable" results kept rather than dropped, docs/DECISIONS.md. A `verify` command comes later |
| [lend402](https://github.com/winsznx/lend402) (Stacks, x402) | A compliance matrix for an x402 seller, a replay guard for settled payments, a spend cap on the paying agent, and a check of the payment's network and asset | Planned for the paid API (M6). Not built yet |
| Precall (our Solana entry in another hackathon; separate repository, program and keys; no shared code) | Publishing only through gates, and a skeptic step. "Agents that learn from misses" was not adopted | The gates (packages/agent/src/gates.ts), a skeptic step that can veto each rule, and a deterministic verifier of every claim and number |
| Hindsight (reference project) | Hindsight: a Sui prediction market built for the Tatum x Walrus Total Recall hackathon (Track 01). Tailcall adapts one idea from it: a credibility weight n/(n+20) that shrinks a Brier skill score toward zero when the sample is small. The weight is defined in docs/CLAIM_LEDGER.md, and the scoring script shows it beside each result (`w` and `bss_shrunk` in results.json). No code was copied. | The weight `w = n / (n + 20)` and the Brier skill score against B1 are defined in docs/CLAIM_LEDGER.md section 4 |

Precall and Tailcall both commit AI calls on Solana, a week apart. They are separate entries with
separate code, programs and keys.

## Licence

Our code is under the MIT licence (LICENSE). The licence does not cover CoinGecko data or the
CoinGecko and GeckoTerminal names and logos, which belong to their owners and are used under the
CoinGecko API terms (docs/TERMS.md).
