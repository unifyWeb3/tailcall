# Tailcall

Tailcall is for Solana DEX traders and trading agents who, before a buy next week, need to know
whether a new pool's liquidity and price will hold for the next hour, from an AI agent whose every
past forecast is sealed on Solana before the outcome and can't be deleted.

Data provided by [CoinGecko](https://www.coingecko.com) (https://www.coingecko.com/en/api/).
On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com). Tailcall is an independent
project, not affiliated with or endorsed by CoinGecko.

- **Live page:** `<add the Vercel URL>`
- **Demo video (3 min):** `<add the video link>`
- **Program (Solana devnet):** [`3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB`](https://explorer.solana.com/address/3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB?cluster=devnet)

## What it does

1. **Check a pool.** Paste any Solana pool address on the page. A server function reads the pool
   from the CoinGecko on-chain API, runs the agent on it and returns two probabilities for the next
   hour: `LP_HOLD_1H` (liquidity providers remove less than USD 5,000) and `NO_CRASH_1H` (the lowest
   price stays at or above half of the last complete minute's close). Every number the agent cites
   is checked against the evidence, and three evidence cards name the CoinGecko endpoint and fetch
   time behind each value (`apps/web/src/check.ts`, `apps/web/public/app.js`).
2. **Apply a risk policy.** The result compares both returned probabilities with the threshold you
   pick: Conservative 75%, Balanced 60%, Speculative 45%. Both rules must clear the threshold and
   pass their gates. A pass links to the token on Jupiter, the pool on GeckoTerminal and the token
   on Solscan; a block shows a disabled `Swap guardrail blocked` action. `Copy guardrail JSON`
   copies a receipt with `pool`, `policy`, `decision`, `rules`, `calibrationK`, `checkedAt` and
   `programId`.
3. **See the track record.** Below the check, the page reads every sealed call straight from the
   Solana program in your browser: wins, losses, pending and unresolvable calls, with a raw-account
   inspector and Solana Explorer links (`apps/web/public/app.js`). No Tailcall server is involved.
4. **Seal forecasts.** A worker on GitHub Actions scouts new and trending pools every 13 minutes,
   forecasts the two rules, and commits a hash of each call to the program before its hour starts.
   After the hour it reveals the call, resolves the outcome from CoinGecko data and writes it on
   chain (`apps/worker/src/live/`, `.github/workflows/tick.yml`).

## Screenshots

<!-- 2 to 4 screenshots, required for the submission. Add the files, then replace each line. -->
1. `<screenshot: the result for a pool: policy bar, both probabilities and the formula line>`
2. `<screenshot: the three evidence cards with CoinGecko endpoints and fetch times>`
3. `<screenshot: the sealed-calls scoreboard>`
4. `<screenshot: the account inspector open on one call>`

## Run it locally

Requirements: Node 22 or later and pnpm 10 (`corepack enable`). Nothing below needs a key until the
live check page.

```sh
git clone https://github.com/unifyWeb3/tailcall && cd tailcall
pnpm install
cp .env.example .env          # placeholders only; .env is git-ignored
pnpm ci                       # secret scan, no-any check, typecheck, tests; no network
pnpm verify                   # checks every sealed call against devnet; no key, no funds
```

`.env.example` has empty values for both API keys and a safe default for `CALIBRATION_K`, so the
test suite and `pnpm verify` run with the copied file as it is.

Check page and its server function:

```sh
pnpm web:build                # bundles apps/web/src into apps/web/api/check.mjs
pnpm web:dev                  # http://localhost:3000, reads .env; no Vercel account needed
```

The live check needs `COINGECKO_API_KEY`; with `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODELS` it
also writes a forecast, and without them it returns the evidence only. If port 3000 is busy, run
`PORT=4173 pnpm web:dev`.

## Deploying the page

Vercel, project root `apps/web` (Framework Preset: Other). `apps/web/vercel.json` turns off install
and build, serves `public/` and runs the committed bundle `api/check.mjs` (up to 180 s).

Set these as server-side environment variables in the Vercel project:

| Variable | Needed for | Value |
|---|---|---|
| `COINGECKO_API_KEY` | every check | your CoinGecko Pro key (secret) |
| `LLM_BASE_URL` | a forecast | an OpenAI-compatible base URL |
| `LLM_API_KEY` | a forecast | that provider's key (secret) |
| `LLM_MODELS` | a forecast | comma-separated fallback chain |
| `CALIBRATION_K` | explicit calibration | `0.1` (the check route defaults to it) |

They are never sent to the browser. Without the three LLM variables the page returns evidence only.
Run `pnpm web:build` and commit the bundle after changing anything under `packages/` or
`apps/web/src/`.

## How the CoinGecko API is used

One Pro API key, read only on the server (the GitHub Actions worker and the Vercel function). The
client refuses any endpoint outside this list before sending (`packages/data/src/client.ts`):

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/new_pools`, `/trending_pools` | the worker's scout; the page's three sample pools |
| `/onchain/networks/solana/pools/{address}` | reserve, quote-side and base-side liquidity, locked liquidity, buyers plus sellers, price, age, DEX |
| `/onchain/networks/solana/tokens/{address}/info` | mint and freeze authority, honeypot flag, holder count, token score |
| `/onchain/networks/solana/pools/{address}/ohlcv/minute` | 1-minute and 5-minute candles: lows against the last close, candle gaps, the crash outcome |
| `/onchain/networks/solana/tokens/{address}/top_holders` | top-10 and largest-holder shares |
| `/onchain/networks/solana/pools/{address}/trades` | buys and sells in the last hour, in count and USD |
| `/onchain/networks/solana/pools/{address}/liquidity_events` | liquidity adds and removes in the last hour, and the LP outcome |
| `/key` | our own credit usage; the agent stops when under 20% of the monthly credit is left |

The endpoint list, with the features taken from each, is in `packages/agent/src/endpoints.ts` and
`packages/agent/src/featurizer.ts`. A planner step picks up to four of the optional endpoints per
pool. Raw answers are kept encrypted for 24 hours at most (see Data and terms below). The check
page keeps nothing: each check runs on a temporary store that is deleted when the answer is sent.

## How Solana is used

An Anchor program on devnet (`programs/tailcall/src/lib.rs`) holds Tailcall's record.

- **Program ID:** `3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB`
- **Agent account (PDA):** seeds `["agent", authority]`. Holds the name, the resolver key, and the
  counts of calls committed, revealed, resolved and unresolvable, the Brier sum and the YES count.
- **Call account (PDA):** seeds `["call", agent PDA, call_id as u64 little-endian]`. Holds the
  commitment, rule, t0, horizon, commit time and slot, status, p (after reveal), outcome and
  reason code. The layout is decoded in the browser in `apps/web/public/app.js`.
- **Instructions:** `init_agent`, `commit_call` (only before t0, at most 15 minutes ahead),
  `reveal_call` (the program recomputes the hash and refuses a mismatch), `resolve_call` and
  `mark_unresolvable` (resolver key only). There is no instruction that closes or edits a call.
- **Commitment:** SHA-256 over the agent's address, the call id, the call bytes and a secret salt
  (docs/HASHING.md), so a commitment can't be copied by another agent.
- **Upgrade authority:** as of 2026-12-12 the program is still upgradeable (authority
  `6brreydC3kkG5BYELWYC3vBpFRYQTHd4ha2KEgrBiAFH`). It is revoked before the first production call
  (D77), and the live worker refuses to start on devnet while it is not. The page reads and shows
  the current status from chain.
- **Production agent:** authority `EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD`. A separate
  rehearsal agent (`5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w`) is labelled as such on the page.

## Calibration

Before sealing, the agent ran in shadow mode on real pools (`ledger/shadow-spread.json`). Its raw
forecasts were overconfident: on `LP_HOLD_1H` the mean raw p was 93% while 52% of pools held. Its
Brier skill score against the running base rate (B1) was negative.

Sealed calls therefore shrink the raw p toward B1 (D70, D81, D85):

```
p = B1 + K × (raw − B1),   K = 0.1
```

B1 is the YES share of the rule's calls already resolved on chain (5000 bps before any). K is set
in `.github/workflows/tick.yml`, before the first production call. Replayed on the shadow record:

| Rule | Shadow calls with B1 | BSS, K = 1 (off) | BSS, K = 0.1 |
|---|---|---|---|
| `LP_HOLD_1H` | 52 | −0.68 | −0.01 |
| `NO_CRASH_1H` | 35 | −0.59 | −0.02 |

Calibration removes the overconfidence. It does not show an edge: on the shadow record every K
above 0 still scores below the base rate. Whether the agent beats B1 is what the sealed record
will show; `results.json` reports it either way, including a negative score. The check page uses
the same formula and the same K, with B1 from the shadow record, and prints the formula with each
answer.

## Limitations

- Two rules, one-hour horizon, Solana only, devnet records.
- The shadow record does not show skill over the base rate; see Calibration.
- The check page's answer is not sealed and not part of the record.
- Not financial advice.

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

The check page (`apps/web`) keeps the same items for one request only, in a temporary directory
under a random key that is deleted when the answer is sent.

The probe shadow (constant forecaster, D67) keeps the same items in `data/probe/`, and the live
worker in `data/live/` (`data/rehearsal/` for the devnet rehearsal), all under the same purge. Data reports (`pnpm data:report`, aggregates only) go to `data/reports/`. Nothing in `data/`
is committed to git.

### What we show

- Cards and the check page show Coingecko values only as displayed values next to
  "Data provided by CoinGecko". The check page fetches them fresh for each request, caches nothing,
  and its evidence cards name the endpoint and fetch time behind each value. Stored evidence is
  kept for 24 h at most; after that the value is no longer available to show.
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

## Submission readiness

State on 2026-12-12, branch `restyle-check-page`.

- [x] `pnpm run ci` passes: secret scan, no-any check, typecheck and the full test suite.
- [x] `pnpm web:build` regenerates `apps/web/api/check.mjs` from `apps/web/src`.
- [x] The page is checked at 1440 px and 390 px, light and dark, with a mocked API and no horizontal
      overflow.
- [x] The policy bar, guardrail actions, evidence cards and clipboard receipt are exercised in a
      headless browser; the receipt carries the seven keys listed under "What it does".
- [x] `CALIBRATION_K=0.1` is set in `.github/workflows/tick.yml`; the check route defaults to the
      same K.
- [x] `.env.example` has empty values for both API keys; no secret is tracked.
- [ ] Program upgrade authority revoked, and `pnpm verify --strict` reports `none (immutable)`.
- [ ] The `tick` environment's secrets and variables are set before the first scheduled run.
- [ ] Live page URL and demo video added at the top; screenshots added under Screenshots.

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
