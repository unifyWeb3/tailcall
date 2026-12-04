# Claim ledger

Registered: 2026-12-04, in the M0 commit, before any live Coingecko call by this repository and
before any call is sealed on chain. The git commit containing this file is its timestamp.

## 0. Freeze rules

1. This file is never edited after the M0 commit, except to append dated lines to section 7
   (status log), each in its own commit.
2. Until the first `commit_call` lands on chain, dated addenda are allowed as new files
   (`docs/CLAIM_LEDGER_ADDENDUM_<YYYY-MM-DD>.md`); this file stays untouched. An addendum may only
   restore evaluability or recheckability (for example a gate threshold that makes a rule's
   outcomes all one way, or a field Coingecko does not return). It may never be made for model
   skill. Each addendum states its reason and the evidence.
3. After the first sealed call: no changes of any kind.
4. Claims are never dropped. A claim that fails is published as failed. A claim without enough
   data is published as "not evaluable".
5. Shadow mode first: for at least 24 hours before the first sealed call, the full pipeline runs
   with no chain writes. Its outcome base rates per rule are reported in docs/PROGRESS.md (and in
   an addendum if they force an evaluability change under rule 2).

## 1. What is scored

Every call sealed on chain by the Tailcall agent is scored. There is no post-hoc filtering:
the set of scored calls is the set of `Call` accounts of the agent PDA, and
`agent.calls_committed` must equal that count. A call is a probability `p` (basis points,
100..9900) that a rule resolves YES for one pool over one window.

Timing: `t0` is the start of the window. When the worker decides to make a call at time `d`, it
sets `t0` to the first minute boundary at or after `d + 180 s`. The program rejects any commit
whose chain time `committed_ts` is later than `t0`, so every call is sealed before its window
opens. A commit that misses `t0` is abandoned and never sealed late; abandoned attempts are not
calls and are counted separately in the ops report.

## 2. Rules (outcome definitions)

Both rules resolve from the Coingecko API only (Solana network id `solana`, base URL and key
header per research). All decimal strings are compared in exact decimal arithmetic, never as
floats. Resolution runs no earlier than `horizon_ts + 15 min`, so the last candle and event are
final.

### Rule 1: `LP_HOLD_1H` (rule_id 1)

"Liquidity providers do not remove USD 5,000 or more from the pool in the hour after t0."

- Window: `t0 < block_timestamp ≤ horizon_ts`, `horizon_ts = t0 + 3600`.
- Source: `GET /onchain/networks/solana/pools/{pool}/liquidity_events?per_page=50`, following
  `meta.next_cursor` until an event at or before `t0` is reached or the cursor ends, at most
  20 pages.
- `removed_usd = Σ volume_in_usd` over `kind = remove` events in the window. Gross: `add` events
  do not offset removals.
- **YES** if `removed_usd < 5000` (threshold_param 500000 US cents). **NO** otherwise. The 5,000 is
  a fixed cap, not a share of anything.
- If the 20-page cap is reached before an event at or before `t0` and `removed_usd` is still below
  5000, the call is `Unresolvable` with `NO_DATA` (unseen pages could hold removals). If removals
  already reach 5000 within the pages read, the outcome is NO.
- An empty window is YES (no LP removal). This is sound only because of the DEX coverage gate
  (section 3): the rule is called only on DEXes where liquidity_events have been observed.
- Why a fixed constant: liquidity_events does not reach back to pool creation (a pool created
  2026-12-04 showed one `remove` and no `add` for its initial liquidity; a pool created 2025-09-25
  showed no events), so the pool's total LP deposit at t0 cannot be rebuilt as a denominator.
  Evidence: docs/DECISIONS.md D9.

### Rule 2: `NO_CRASH_1H` (rule_id 2)

"The pool's base-token price does not fall below half of its reference price in the hour after t0."

- Source: `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=base&before_timestamp={horizon_ts}`.
  Candles are `[ts, open, high, low, close, volume]`, `ts` = minute start.
- Reference `P0`: the close of the latest candle with `ts + 60 ≤ t0` (the last complete minute at
  or before t0), read from history at resolution, so anyone can recompute it. Because t0 is at
  least 180 s after the decision, P0 can include trades the agent never saw; the agent forecasts
  against it all the same.
- Eligibility at decision time `d`: the latest candle with `ts + 60 ≤ d` must end no more than
  10 minutes before t0 (`ts + 60 ≥ t0 − 600`); otherwise no call is made. At resolution, if no
  candle with `t0 − 600 ≤ ts + 60 ≤ t0` exists in history, the call is `Unresolvable` with
  `NO_DATA`.
- Window: the candles with `t0 ≤ ts ≤ t0 + 3540`, i.e. the 60 whole minutes of (t0, horizon_ts]
  at one-minute resolution. A minute with no candle had no trades.
- **YES** if `min(low over window candles) ≥ 0.5 × P0` (threshold_param 5000 bps). **NO** otherwise.
- No outlier or wick filtering.
- **Zero candles in the window is missing data**, not a YES: the call is marked unresolvable.

### Unresolvable (both rules)

The resolver never guesses. A call is marked `Unresolvable` with a public reason code:

| Code | When |
|---|---|
| `GONE` | the pool returns 404 at resolution |
| `API` | non-200, timeout or rate limit persisting until `horizon_ts + 6 h` |
| `INVALID` | the response fails its schema or invariants until `horizon_ts + 6 h` |
| `NO_DATA` | a required field is null or absent in the window (for example `volume_in_usd`), the liquidity_events page cap is hit with removals still below the cap, NO_CRASH has zero window candles, or no reference candle exists in history |

Unresolvable calls are excluded from Brier scores, counted, and published per rule with their
codes (a high void rate is itself a finding).

A call committed but never revealed by `horizon_ts + 6 h` is scored as Brier 1.0 (the worst
case) and listed by name.

## 3. Eligibility (gates at decision time)

A call is sealed only if every gate passes. Gate results are inside the sealed call bytes.

- Pool on Solana, from `new_pools` or `trending_pools`.
- Not on a bonding curve: excluded when `launchpad_details.completed` is `false`.
- Pool age at t0 at least 30 minutes.
- `reserve_in_usd` at least 10,000.
- Quote-side liquidity (`quote_token_liquidity_usd` with `include_composition=true`) at least 2,500.
- At least 10 buyers plus sellers in the last hour (`transactions.h1.buyers + transactions.h1.sellers`
  on pool detail; a wallet that both bought and sold counts twice; a missing field means not
  eligible).
- Evidence fresh (every item fetched within the 120 s before the commit is sent), complete,
  schema-valid and grounded; skeptic no veto; credit headroom at least 20% of the monthly cap;
  no open call for the same pool and rule.
- `NO_CRASH_1H` only: a reference candle as defined in rule 2.
- `LP_HOLD_1H` only: the pool's DEX is on the LP coverage list. The list is the DEXes on which
  shadow mode observed at least one `add` and one `remove` event; it is frozen in an addendum
  before the first sealed call. Until then no `LP_HOLD_1H` call is sealed.

## 4. Scoring

- Per call: `brier_e8 = (p_bps − 10000·o)²`, o ∈ {0, 1} (docs/HASHING.md section 8). A rule's Brier
  score BS is the mean over its resolved calls.
- Baselines, per rule, computed for each call (two only: both can be recomputed by anyone from
  on-chain outcomes):
  - **B0**: p = 5000 bps.
  - **B1** (primary): the share of YES among that rule's calls resolved on chain before this
    call's t0, in bps, clamped to [100, 9900]; 5000 bps when there are none. No lookahead.
    Leave-one-out over all resolved calls is reported beside it as a robustness check; no claim
    depends on it.
- **Brier skill score** vs B1: `BSS = 1 − BS_model / BS_B1`. 95% interval by percentile bootstrap
  over that rule's resolved calls: 10,000 resamples, seed 20261204, PRNG named in `results.json`.
- **Evaluable**:
  - C1 and C5: at least 30 resolved calls of the rule **and** at least 5 YES and 5 NO outcomes.
  - C2 and C4: at least 30 sealed calls (any outcome mix).
  - C3: evaluated on its chaos trials; no call minimum.
  Otherwise the claim's status is "not evaluable" and no headline number is shown.
- **Sensitivity** (C1 and C5, reported beside the claim, never used for its status): BSS
  recomputed with every `Unresolvable` call of the rule scored as YES, then as NO.
- **Credibility** (display only, not scored): `w = n / (n + 20)`, n = resolved calls of the rule.
  The UI shows our p, B1's p and w side by side.
- Evaluation cut-off: 2026-12-14 12:00 UTC (freeze). Calls whose `horizon_ts + 6 h` is after the
  cut-off are listed as pending, never dropped.
- Every number quoted in the README or UI comes from `results.json`, generated by script;
  `results.sha256` is its hash.

## 5. Claims

| Id | Claim | Supported if | Falsified if |
|---|---|---|---|
| C1 | On `LP_HOLD_1H`, Tailcall beats the base rate: BSS vs B1 > 0 | BSS > 0 and the 95% interval's lower bound > 0 | BSS ≤ 0 |
| C2 | Zero ungrounded numerals in published cards (a hard gate); the first-pass grounding rate is reported | no published card contains a numeral the verifier cannot match to its evidence | any such card exists |
| C3 | Crash safety: under `kill -9` at each failpoint (`after_store`, `after_sign`, `after_send`, `after_confirm`), 10 trials each, in both `--once` and `--daemon` modes, on a local validator | every trial ends with exactly one `Call` account per intended call, no orphaned `SENT` rows after recovery and no duplicate events | any trial violates one of these |
| C4 | Completeness: every sealed call ends `Resolved` or `Unresolvable` (or is listed as never revealed), and `agent.calls_committed` = number of `Call` accounts = calls in `ledger/` | all equal and every call accounted for | any mismatch or a call missing from `results.json` |
| C5 | On `NO_CRASH_1H`, Tailcall beats the base rate: BSS vs B1 > 0 | as C1 | as C1 |

For C1 and C5, "BSS > 0 but the interval includes 0" is reported as **not falsified, inconclusive**.
Their status uses the primary analysis only; the void sensitivity (section 4) is shown beside it.
Evaluability per claim is in section 4. C3 has 80 trials (4 failpoints × 10 × 2 modes).

## 6. What others can recheck

| Item | How | Needs |
|---|---|---|
| Commitment, reveal, timing (`committed_ts ≤ t0`), counters | `pnpm verify` against devnet | nothing |
| NO_CRASH outcomes | `pnpm recheck` re-fetches OHLCV | no key (GeckoTerminal keyless) or any Coingecko key |
| LP_HOLD outcomes | `pnpm recheck` re-fetches liquidity_events | a Coingecko Analyst key or higher |
| B1, BSS, intervals | recomputed from on-chain outcomes and `ledger/` | nothing |
| Eligibility gate inputs, C2 grounding | not independently recheckable: they rest on Coingecko values at t0, which terms-safe mode keeps private and purges after 24 h | stated limitation |

## 7. Status log

Append-only, newest last. Format: `YYYY-MM-DD HH:MM UTC | claim | status | evidence`.

- 2026-12-04 | C1–C5 | registered | this file
