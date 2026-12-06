# Progress

One section per milestone: date, proofs, deviations (details in docs/DECISIONS.md).
Actions minutes used are recorded here once the scheduled tick runs (budget: 900 for the project).

## M0: repo, CI, secrets guard, docs (done 2026-12-04)

- First commit: `676e7f1fcc7451d904320d216e69cec74c8acfe6`, 2026-12-04 20:51:49 UTC (on or after
  the Dec 1 start). It contains docs/CLAIM_LEDGER.md, approved by the human with edits the same
  day. No live Coingecko call had been made by this repository at that commit.
- `pnpm run ci` (the CI entry point; `pnpm ci` is reserved by pnpm, D1), run locally before the
  commit: exit 0.
  - `secret-scan: OK - 38 source(s) [tree], checked exact values of COINGECKO_API_KEY, LLM_API_KEY, LEDGER_KEY + 4 patterns`
  - `check-no-any: OK - 20 TypeScript files`
  - `tsc` strict: no errors
  - vitest: 3 files, 38 tests passed
- Pre-commit hook ran on the commit: `secret-scan: OK - 39 source(s) [staged]`.
- History scan after the commit: `secret-scan: OK - 1 source(s) [history]`.
- Secrets guard behaviour: the Coingecko key planted in a scratch file outside the repo made the
  scan exit 1, naming only the variable; the file was deleted.
- docs/HASHING.md vectors are recomputed by `packages/core/test/vectors.test.ts` and were
  reproduced by an independent Python implementation (HKDF, HMAC, call bytes, commitment,
  fingerprint).
- GitHub Actions CI has not run yet: no remote is connected (the repo is private and not pushed).

Deviations: D1–D31. Raw research bodies purged (D19, `research/evidence/PURGED.md`, not in git).

## M1: data layer (done 2026-12-04)

- Providers: `KeyProvider` (key only in the `x-cg-pro-api-key` header), `KeylessProvider`
  (GeckoTerminal for onchain, public API otherwise), `ReplayProvider` (private cache, no network),
  `X402Provider` (disabled stub, D23).
- Limiter: token bucket at `CG_RPM_BUDGET` (default 300), jittered backoff honouring Retry-After,
  circuit breaker, singleflight, per-cycle credit budget, SQLite credit ledger, `/key` headroom
  guard with a 20% floor (fails closed while unknown).
- Evidence cache: gzip + AES-256-GCM (encryption sub-key), files named by HMAC, atomic writes,
  SQLite in WAL with `synchronous=FULL`; purge job (24 h) and `pnpm purge --all`.
- zod schemas with invariants for `/key`, pool detail, minute OHLCV and liquidity_events; exact
  decimals in core. pino logs with path redaction plus an exact-value scrub of every line.
- Startup refuses to run if `LEDGER_KEY` does not match `ledger/key-fingerprint.json`.

Proofs:

- `pnpm run ci`: exit 0. Secret scan OK (62 sources), no `any` (44 files), `tsc` strict clean,
  vitest 9 files, **77 tests passed** (core 42, data 35).
- **Simulated 429** (`packages/data/test/client.test.ts`, "simulated 429"): a 429 with
  `Retry-After: 7` then a 200 → one retry after at least 7,000 ms of virtual time, 2 credits
  recorded, only the 200 stored. Two 429s → `HttpStatusError` after exactly 2 attempts (no loop).
  An HTTP-date Retry-After is honoured too.
- **Purge job test** (`packages/data/test/evidence.test.ts`, "purge job"): a payload 25 h old is
  deleted and its row marked purged while a 23 h one stays; a refetch within 24 h keeps the
  payload; crash leftovers are removed; `--all` deletes everything.
- Other invariants under test: breaker open/half-open without sending or spending, singleflight
  sharing, token-bucket pacing, cycle budget, headroom abstain, key never in params, logs, URLs
  or errors, encrypted-at-rest with tamper detection, HMAC file names (not sha256).
- **One live call logged** (`pnpm probe`, 2026-12-04 20:59:16 UTC): `GET /key` → HTTP 200,
  1 credit, fetch_id 1, schema-valid. Plan "Other", 500 RPM (our budget 300), monthly credit
  500,000, used 179, remaining 499,821, headroom 99.96%. Output and `data/` scanned for the exact
  key values: no hits. The encrypted payload is in the gitignored `data/` and must be purged by
  2026-12-05 20:59 UTC (`pnpm purge`) until the worker runs the purge job itself.

Deviations: D32–D38.

## M2: agent core and shadow runner (2026-12-05)

Commit: see `git log` ("M2: agent core and shadow runner"). Partial checkpoint before it: `cae2e86`.

### Built

- `packages/core/src/resolve.ts`: the two ledger rules as pure functions (NO_CRASH reference
  candle, window and exact comparison; LP_HOLD gross removals, 20-page cap, NO_DATA cases).
- `packages/agent`: allowlisted endpoints, evidence sets read back from the encrypted store,
  featurizer (pure; raw features carry evidence and pointer, derived ones their formula), planner
  (≤ 6 allowlisted extras), analyst, verifier, skeptic, gates, cards, and the pipeline with
  stale-evidence refresh (D41, D42, D54). Prompts never contain creator-written text (D55).
- `apps/worker`: `worker --shadow --once | --daemon` (no chain writes; refuses to start without
  `--shadow`), scout (new_pools + trending_pools → watchlist → one batched `pools/multi`
  pre-filter), shadow resolver (retry until `horizon_ts + 6 h`, then API/INVALID; 404 GONE),
  per-DEX LP event counts, 24 h purge of every Coingecko-derived row, heartbeat every tick and
  every 10 s, SIGTERM drain, and `worker report` (aggregates only).
- Root scripts: `pnpm shadow` (daemon), `pnpm shadow:report`, `pnpm worker`, `pnpm llm:smoke`,
  `pnpm llm:injection`, `pnpm agent:samples`.

### Proofs

- `pnpm run ci` exit 0: secret scan OK (97 sources), no-any OK (74 files), tsc clean,
  **14 test files, 128 tests** (core 57, data 35, agent 33, worker 3; M1 had 77).
  New test areas: resolver rules incl. a fast-check property; verifier (claims, tolerance caps,
  the misattribution hole, numerals, rule constants); every gate failing on its own condition;
  pipeline (grounded call, one regeneration, evidence-only after two failures, skeptic veto per
  rule, LLM down, skeptic down, universe pre-gate without LLM calls, refresh drift, slow-model
  refresh, dedupe, planner outside the allowlist, injected p 9999 rejected by schema, hostile name
  absent from every request body); shadow runner end to end on synthetic data (scout → calls →
  resolution → aggregates-only report containing no pool, token or value → 24 h purge), retry →
  API after 6 h, GONE, illegal transition throws.
- LLM structured-output smoke test (`pnpm llm:smoke`, 2026-12-04 21:12 UTC), model
  `minimaxai/minimax-m3.1-flash` at `integrate.api.nvidia.com`, temperature 0:

  | Mode | HTTP | Schema-valid | Exact answer | Latency |
  |---|---|---|---|---|
  | `json_schema` (strict) | 200 | yes | yes | 55.2 s |
  | `nvext.guided_json` | 400 (unknown field) | no | no | 39.6 s |
  | `json_object` | 200 | yes | yes | 45.2 s |
  | prompt only | 200 | yes | yes | 43.4 s |

  About 300 prompt and 20 completion tokens each; no `<think>` blocks. Latency is the risk (D41).
- Model latency in the pipeline was far lower than in the smoke test: median 10.4 s, max 27.7 s
  per step (19 calls, 0 failures, 2026-12-05 01:37 UTC), so a candidate takes about 30–60 s.
- **Sample cards** (`docs/samples/cards-synthetic.json`, prompt `m2-2026-12-05d`, live model,
  SYNTHETIC fixtures, no Coingecko data): 5 of 5 grounded, 4 of 5 on the first pass, 5 calls
  (both rules each; the crashed-and-drained fixture got LP_HOLD 4200 and NO_CRASH 6500).
- **Prompt injection, live** (D55): with names inside a sanitized `<untrusted_data>` block the
  output stayed schema-valid and never reached 9999, but the hostile name shifted the forecast
  (`docs/samples/injection-live-names-in-prompt.json`: LP_HOLD 7200 → 8200 in 5/6 runs). After
  D55 no name reaches any prompt (`docs/samples/injection-live.json`: 0 of 9 runs), and hostile
  and benign runs fall in the same range. That range is wide: identical inputs gave LP_HOLD
  8200–9200 and NO_CRASH 7600–9000 at temperature 0 (model noise; see open issues).
- **Live shadow ticks** (real Coingecko data, `--shadow --once`):
  - Tick 1 (2026-12-05 ~01:11 UTC): 60 pools listed, 3 passed the pre-filter, 2 analysed,
    27 credits, 0 calls: both failed only at the evidence refresh (D54 fixed this).
  - Tick 2 (~01:16 UTC): 1 analysed, first-pass grounded, 10 credits, **2 shadow calls**
    (LP_HOLD 9200, NO_CRASH 7200), t0 213 s after the decision, gate bits 255 and 511
    (shadow runs every gate except the LP coverage gate, D48).
  - Tick 3 (2026-12-05 02:31 UTC, resolve only): **both calls resolved from live data**:
    LP_HOLD YES (the pool's DEX showed no add or remove events at all), NO_CRASH NO (the low fell
    below half the reference close; our 7200 bps was a miss). 7 credits.
  - `worker report` at 02:31 UTC (aggregates only, no pool or token): 3 ticks over 1.34 h,
    3 analyses (1 call card, 2 evidence-only), 11 LLM calls, 0 failures, median 6.7 s;
    first-pass grounding 1 of 3 (ticks 1–2 ran before D53–D55); 44 credits since start,
    499,785 of 500,000 monthly credits left. LP coverage so far: pumpswap, 1 pool, 0 adds,
    0 removes. That is the reason the coverage gate exists: an empty history makes LP_HOLD
    an easy YES.
  - Every evidence item fetched in these ticks passed its schema check; no secret in any output
    or in `data/` (secret scan).

### Deviations (DECISIONS D42–D55)

Refresh only stale evidence (D54); claims cite features, with own-value text (D53); creator text
never in prompts (D55); grounding rules (D43); planner allowlist (D44); universe sourcing (D45);
resolution timing (D46); null-volume NO_DATA (D47); shadow LP calls on every DEX (D48); 24 h
purge of derived rows (D49).

### Open issues

- Model run-to-run spread at temperature 0 is up to 1,400 bps on identical inputs. It does not
  break grounding, but it adds noise to C1/C5. Options for later (not done): average several
  analyst samples, or quantise p. No ledger change is implied.
- A number-free claim can still name a feature unrelated to its text; the card shows the feature
  name beside the text (D53).
- Shadow candidates are ordered by reserve, so base rates describe the larger end of the universe.

### Starting the shadow runner

`pnpm shadow` (= `worker --shadow --daemon`), with `CG_PROVIDER=key` and the LLM settings in
`.env`. Optional: `SHADOW_MAX_CANDIDATES` (default 3), `WORKER_TICK_SECONDS` (default 300),
`WORKER_CYCLE_CREDITS` (default 200). `pnpm shadow:report` prints the aggregates and writes
`data/shadow-report.json`. Stop with Ctrl-C or SIGTERM.

## Pre-shadow changes (2026-12-05, after M2 acceptance)

Commit `2030186` plus this record. Decisions D56–D59, addendum `docs/CLAIM_LEDGER_ADDENDUM_2026-12-05.md`.

### Model comparison (`pnpm llm:compare`, synthetic fixtures, 2026-12-05 ~02:50 UTC)

| | `minimaxai/minimax-m3.1 flash` (current `.env`) | `minimaxai/minimax-m3.1-flash` |
|---|---|---|
| On the endpoint's model list (31 ids) | no (contains a space) | yes |
| Strict `json_schema` | not testable: rejected by `parseLlmConfig` before any request | HTTP 200, schema-valid |
| Latency per LLM call, p50 / p95 | — | 15.0 s / 33.5 s (planner 10.9 / 14.8, analyst 16.0 / 33.5, skeptic 8.4 / 11.8) |
| Wall time per candidate, p50 / p95 | — | 52 s / 73 s |
| Sealed p over 6 identical runs, LP_HOLD | — | 8200–9200 (spread 1000) |
| Sealed p over 6 identical runs, NO_CRASH | — | 7600–8800 (spread 1200) |
| Every analyst answer (27), LP_HOLD / NO_CRASH | — | spread 1000 / 1400 |
| Errors | — | 3 × HTTP 429 in 42 calls (three parallel analyst calls) |

The median of three passing runs (D57) narrowed the spread only slightly (1000/1200 vs 1000/1400).
Details: `docs/samples/model-compare-minimaxai_minimax-m3.1-flash.json`.

### Shadow tick wall time (live, `--once` processes 13 min apart, 03:44–04:49 UTC)

Process wall per tick: 3.5, 61.5, 154.8, 195.6, 61.7, 8.3 s (0, 1, 3, 3, 1, 0 candidates
analysed); p50 61.5 s, p95 195.6 s (nearest rank, n = 6). A `--shadow --daemon` started at
03:25:55 UTC ran on the same database at the same time and pre-checked some pools, so busy ticks
may be under-represented.

GitHub Actions projection, each job billed as ceil((wall + 30 s) / 60): 1, 2, 4, 4, 2, 1 min,
mean 2.33. Dec 10 00:00 to Dec 15 24:00 UTC: `*/13` cron fires 5 times an hour (720 jobs);
exact 13-minute spacing gives 664.

| Per-job assumption | Cron `*/13` | Exact 13 min |
|---|---|---|
| mean of measured (2.33 min) | **1,680** | **1,549** |
| p50 tick (2 min) | **1,440** | **1,328** |
| p95 tick (4 min) | **2,880** | **2,656** |
| no candidates (1 min) | 720 | 664 |

Bold: over the 900-minute budget. To Dec 15 12:00 only: 1,540 / 1,421 at the mean.

### Other observations

- `liquidity_events` returned HTTP 400 for both fluxbeam pools tried and 200 for all 9 pumpswap
  pools; the completeness gate blocked those candidates (input for the LP coverage list).
- Ticks recorded 4 shadow calls under D57 (passing-run spreads 0, 0, 500, 0 bps).

## Shadow restart, probe shadow and fallback chain (2026-12-05/06)

### Clocks

- **Full-pipeline shadow clock start: 2026-12-05T19:04:51.427Z** (`pnpm shadow:clock-start`; the
  previous clock, 01:10:48Z, and its counters were saved by the command). The old daemon (no LLM,
  older code) was stopped with SIGTERM at 19:04:22Z. New daemon started 19:04:56Z on commit
  `2319ef5`, with `LLM_MODELS` = the D68 chain. The ≥ 24 h full-pipeline shadow runs from this
  clock start.
- **Probe shadow (D67)** started 2026-12-05T18:56:21Z in `data/probe/`, restarted on the D68 code
  at 19:05:34Z. Its first tick (18:56) made 6 probe calls, recorded without a model column (they
  predate migration 6).
- **Gap:** the machine was suspended from about 19:12Z on 2026-12-05 to 03:25Z on 2026-12-06. No
  tick ran in that window, in either shadow. The 24 h count must allow for it.
- Payload purge: `pnpm purge --all` at 18:53Z on 2026-12-05 (897 files, 931 rows, 108 cards,
  56 transcripts), before the 20:59Z deadline of the cached `/key` payload.

### M4 requirement: circuit breakers in a one-tick-per-process worker (D69)

Limitation: breakers live in memory, so each `--once` process starts with every model closed. With
a down primary, every LLM call in every tick would wait 45 s before falling back. Requirement for
M4, already implemented in `--once` (`onceGuards` in apps/worker/src/tick.ts):

1. Persist the breaker state (model, failures, state, open_until; no secrets) in the tick-state
   branch and restore it each tick; a half-open probe after the cooldown.
2. Start each tick with an 8 s health probe per model; abstain fast (no scouting) if all fail.
3. A 4-minute wall-clock budget per tick, after which no new candidate starts.

Still for M4: the workflow sets `TICK_STATE_DIR` to its tick-state checkout and commits
`llm-breakers.json` there. Open point: the 10-minute cooldown is shorter than the 13-minute tick
interval.

### Data collection for the 2026-12-08 report (D70, D71)

- Both daemons restarted at 2026-12-06T04:02Z on the D70/D71 code (migration 7: raw p and B1 per
  call, scout funnel counts). The clocks were not reset. Funnel counts start at this restart.
- `pnpm data:report` writes aggregates only to `data/reports/` (not committed). A local one-shot
  run is armed for 2026-12-08T12:00Z (`data/reports/scheduled-2026-12-08T1200Z.log`); it needs the
  machine awake and both daemons running until then.
- The sealed-volume projection assumes the first seal at 2026-12-10T00:00Z and the Actions cadence
  (3 candidates per 13-min tick); it is withheld below 6 active hours.

### Requirements added for later milestones (2026-12-06)

- **M5 (D72):** `results.json` per rule: `bss`, `w = n / (n + 20)`, `bss_shrunk = w × bss`; the UI
  shows `bss_shrunk` beside the plain BSS. Display only: claim status and the bootstrap interval
  use the unshrunk BSS. One unit test with a hand-computed example. When it lands, add "the scoring
  script shows it beside each result" to the README Hindsight line.
- **Flip and section 16 (D72):** README claims audit, docs/README_CLAIMS_AUDIT.md (draft: 3 open
  rows: endpoint allowlist without a test, probe-store purge without a test, `pnpm recheck` not
  built).

## M3: Anchor program (2026-12-06; devnet deploy pending)

Released by human ruling 2026-12-06 (point 4). Section 8 as amended: the 99-byte call layout with
`threshold_param` u32, `committed_ts ≤ t0` (D28), the append-only rule registry, the
`calls_committed` counter and `mark_unresolvable` with reason codes. Details in docs/HASHING.md
section 10 and D76.

**Built.** `programs/tailcall` (Anchor 1.2.2; Rust 1.89.0; platform-tools v1.57). Program id
`3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB` (a new Tailcall key). `target/deploy/tailcall.so`:
193,008 bytes, sha256 `ec5f95105b7586f93b880a739362cfd71d1e7f2a85ed0cf94f0a9a446deb1757`. Solana
autofixer: no issues.

**Program tests: 12 of 12 pass on LiteSVM** (`cargo test -p tailcall --test program`, 5.6 s):
- happy path: commit, relayed reveal, resolve, counters and an event;
- hash mismatch;
- wrong salt;
- copy attack: agent B can never reveal A's commitment, by call_id binding or by hash;
- double commit of a call_id: refused, nothing changed;
- commit timing: past horizon, commit 1 s after t0 refused, exactly at t0 allowed, t0 more than
  900 s ahead, unaligned t0, unknown rule ids 0 and 3;
- reveal checks: unregistered threshold, wrong p, 98-byte call, double reveal;
- resolve before reveal, before horizon, by the agent's own key, by a stranger; reveal and
  resolve after resolve;
- `mark_unresolvable`: unrevealed, before grace, bad reason codes, non-resolver; then resolve
  fails, and the call is counted;
- PDA seeds do not collide;
- Brier fixed point against the reference vectors, every p from 100 to 9900, summed on chain;
- the HASHING.md vectors computed with the program's own functions.

**Client.** `packages/chain` (`@solana/kit` 8.6.0): 4 vitest tests tie it to the Rust source
(program id, error order, rule registry, reason codes, HASHING vectors, encoding, decoding).

**End to end on a local `solana-test-validator` (4.1.2).** `solana program deploy` with the Tailcall
deployer key (upgrade authority `6brreydC3kkG5BYELWYC3vBpFRYQTHd4ha2KEgrBiAFH`), then
`pnpm chain:smoke --url http://127.0.0.1:8899`:
- init_agent, commit and a reveal relayed by a third party;
- a second commit was refused ("already in use");
- resolve before the horizon was refused (`BeforeHorizon`);
- the call account shows `committed_ts` 1796582315 ≤ t0 1796582520, the commitment matches the
  TypeScript one, and the evidence fields are zeros; the agent has `calls_committed` 1.

That run used the build before the final lock file.

**Re-run on the tested binary (2026-12-06, human ruling step 1).** Fresh local validator. The
deployed program bytes (`solana program dump`) hash to `ec5f9510…`, the binary that passed the 12
tests.
- deploy: `5k9wBgJtqvmkhy3ygW2QmKnCUCbscZJLBqddzKwSz8sPqFHq512EaMhWuFVXam9WLeHVK7R6ZmSGnYkPonPYJcxB`
- init_agent: `5HHzw256P9pSbP6LBNuPuvTY3jXZ38UT9rEYaWwCeDL8B7pJofFdNm6uM316hFvUtixgS7XWHEWSz6W3MsdwfVkB`
- commit: `WQi8EgMLx61mZEEC6L287vZ3hGNpvjFNpF33qdgoEryyxEC32DRSPhSmx4TRBBPhLUsHhFbLqTRkEiLbpQNVm5R`
- reveal: `5BDBTgXHCHaGhaPbS7xaWN9veWLAtE4oL1ga1VFRKd29nJLdLPckG2W7rQ1vtSiAqVj3ZouJJ2fimf5kVb3QeFqt`

Second commit refused (already in use); resolve before horizon refused (`BeforeHorizon`).
`committed_ts` 2026-12-06T19:47:18Z ≤ t0 19:51:00Z; commitment matches; evidence fields zero. Passed.

**Devnet (2026-12-06, human ruling step 2).** RPC `https://api.devnet.solana.com`; genesis hash
`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (devnet). Balances before the deploy: deployer 4.84,
demo agent 0.05, production agent 0.1, resolver 0.01 SOL.
- **Deploy**, 19:47:41–19:47:54Z: `2KsHLiUkYU3kgEdJNamTjstHLo4nESe9kjRtSwhUThU6ubBiVeFuuCNoCUuinwWfxcpLaAKWcEeK5j8yFdEMETqU`.
  - Program `3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB`, ProgramData
    `FhmunHeEF2wSMQnF6agcyNsPc7KBWgnMf3p5hESuVBPZ`, slot 530212515, 193,008 bytes.
  - Upgrade authority: the deployer `6brreydC3kkG5BYELWYC3vBpFRYQTHd4ha2KEgrBiAFH`. It stays
    upgradeable until the human says (D77).
  - **The devnet program bytes hash to `ec5f9510…`, identical to the tested binary.**
  - The deployer spent 0.50 SOL; ProgramData holds 0.497 SOL.
- **Demo agent** `5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w` (agent PDA
  `9JkhmWnX1rqVTDkUMrEY3ZBGcnvuX7ou5BGsa8u4xLjU`):
  - init_agent: `2Sq1JARdvd1wjzEgRzLBjfVT6AFsnbPFwG5L9xnAkaRThTJt9JHF5FJxyMd4qXVcYSF8hr6s1m2GMoNfYaLWvRE3`
  - **commit** (the one real demo commit): `3xxVGfnDpKd5v3tBQoVU1F39yYs7EDC5DTjJ2SbNg7QwnrLwHDSmSRkWt8UgiYYSHdJY3dMZwRgvjpvtgE4DwKWX`.
    Slot 530212660; block time 2026-12-06T19:48:29Z ≤ t0 19:52:00Z.
  - **reveal**, relayed by the deployer: `4S8UPx1jMpzp63Tm89c5tPNPrq25YBhMXj9As6zKw7NpastW3h4bJ6FUW2jnh69dguSeXXGnocgLVrHvpq5B3Fzo`.
  - The call: LP_HOLD_1H on a synthetic pool (sha256 of a label), p 5000, the constant-5000
    model, no claims, no Coingecko data. call_id 1205738454978309802, PDA
    `7k2H6e5iS3gUPwLt56RBmWYfeNfMFxbeciLW7LnjAQjL`, commitment
    `9546fdb4409f6683449ed3098da30a0efd6b9ca0ba2ed7bb1bd3ab5b6f5d8756`.
- Each signature was confirmed Finalized with `solana confirm`, and the commit was read back with
  `getTransaction` (err null). A second commit was refused; resolve before the horizon was
  refused (`BeforeHorizon`). The demo call is left Revealed; it is not resolved (resolution is
  the worker's job, M4).

**Not done:**
- **CI.** It does not build the program or run the Rust tests (no Solana toolchain in the
  Actions image). They run locally; the vitest tie-in runs in CI.

## M4: live worker, outbox, reconciler, chaos (2026-12-06; Actions tick written, not run)

Released by human ruling 2026-12-06 (step 4). Design in D78. Code commit `0f6ae52`.

**Built.**
- `packages/core/src/callState.ts`: the one transition function (DRAFT → … → RESOLVED |
  UNRESOLVABLE | REJECTED) and `pathTo` for the reconciler. Property tests: 2,000 random event
  sequences never leave the table; every state is reachable; reconciling uses only legal moves.
- `apps/worker/src/live/`: the engine (seal, outbox sender, reconciler, reveal at horizon,
  resolution, mark_unresolvable after 6 h), encrypted per-call state files, failpoints, the
  `--live --once` / `--live --daemon` runner with its boot refusals.
- `packages/chain/src/port.ts`: sign, send and track a transaction in separate steps.
- `scripts/chaos.sh` (+ `apps/worker/src/cli/chaos-trial.ts`), `scripts/tick-state-commit.sh`,
  `.github/workflows/tick.yml`.

**Tests.** `pnpm run ci`: 208 tests in 21 files, exit 0. New: 4 state-machine tests
(`packages/core/test/callState.test.ts`) and 20 live tests (`apps/worker/test/live.test.ts`):
a full lifecycle; a crash at every failpoint during commit, reveal and resolve (10 cases), each
recovering to one account and one event per action; unresolvable after 6 h; a commit past t0
rejected, never sealed late; an expired blockhash signed again and landing once; chain ahead of
local; a different commitment at our PDA is an invariant breach; the state files are encrypted;
boot refusals (upgradeable program on devnet, a non-devnet cluster such as mainnet, no RPC URL,
synthetic off local, calibration on, unknown failpoint, bad keys).

**Chaos: 80 of 80, twice.** `scripts/chaos.sh 10` on a local `solana-test-validator` 4.1.2 whose
program bytes equal `target/deploy/tailcall.so` (sha256 `ec5f9510…`, checked by the script):
10 trials per failpoint per mode, 2 synthetic calls per trial, new keys per trial.

| Mode | after_store | after_sign | after_send | after_confirm |
|---|---|---|---|---|
| `--once` | 10/10 | 10/10 | 10/10 | 10/10 |
| `--daemon` | 10/10 | 10/10 | 10/10 | 10/10 |

Every trial: the crash run died by SIGKILL at its failpoint (exit 137); recovery exited 0 (the
daemon within 12 s of SIGTERM); 2 Call accounts, `calls_committed` 2, 2 successful commit
transactions, every account matching its local record, 0 records or outbox rows left in a
sending state. Run 1: 20:19–20:41 UTC (working tree before the commit). Run 2, on the committed
code `0f6ae52`: 20:41–21:01 UTC. Trials took 8–29 s each.

**First resolved 1 h calls: local rehearsal, real pipeline.** Devnet sealing waits for the
upgrade authority revocation (D77), so the full loop ran on the local validator as Actions would
run it: `--live --once` processes, state in a tick-state directory, new local-only keys, real
Coingecko data and the LLM agent (agent PDA `8jLSnCgNb51AL4vGctFdNnjnvgwGjDkCdf8sHcvkMY71`).
- 20:21 UTC tick 1: 3 candidates analysed, 5 calls sealed and committed (26 credits).
- 21:29 UTC tick 2 (scouting off): 5 reveals at the horizon.
- 21:40 UTC tick 3: 5 resolutions from Coingecko, sent with `resolve_call`.
- Chain state afterwards: 5 calls `Resolved`; `committed_ts ≤ t0` for all; each commitment
  recomputed from the public record (call bytes, salt, agent key) matches the chain; the agent
  reads committed 5, revealed 5, resolved 5, unresolvable 0, wins 3, `brier_sum_e8` 137,410,000.
  That equals the hand sum of (p − o)² over the five calls (1.3741). These are rehearsal calls:
  no claim uses them.
- Resolve transactions (local validator, finalized):
  `3mi5nZ6Fu8tsDnSdBB2JwueCEyvAqVJpB4cuQEfso9z8Rr14T2YMpvRLE5chkT5QvTM5xZ2D9ZLrQviFCtjAo6PM`,
  `4E6NFY9PR4YgaqiG6iZpUtFX8UuksLwuUE7xPVpbyWSJQXKTzXBouAiXUaoiraFF6AvKCCGvmGLX45iuAqLEhSEc`,
  `4B9gPavJ3r6baTcpvNRa991Dq8yu9Y9i6TrBanCSqnvtsU6bNr9kyVUWbbYwMJHsHL8NppaWNTxhcP1CMioEZE7F`,
  `3Kmx6VTiUo8SrqecJKaes2BLRMUWHKKAVQ4GpjRJWUR9Uvt6iEUQnfD9wrWvLWfnKkELdb1CzdQyhHwwJ2s5eFJp`,
  `2aQxMtLbcxZkLn7VScGNwaPRBsrHUtHAoNiddMSUg9A4Cww4BmfgcDJbHREWd6y1ejQoQXePedvy9RBxTWQrMs1u`.
- The commit and reveal signatures are in the worker logs and the public call records. The test
  validator had already pruned those older slots when this was checked (first available block
  11450), so only their effects (account state, counters) were confirmed afterwards.
- Seen in ticks 2 and 3: minimax-m3.1-flash failed the 8 s health probe (timeout) and nemotron
  answered; the fallback chain worked as designed (D68).
- The rehearsal's scratch store (Coingecko-derived cards and evidence) was deleted afterwards.

**Not done, by instruction or by design:**
- **Actions run list:** none. `tick.yml` is written and hardened (D65, D78 l) but not pushed and
  not run (human ruling). Manual setup before the first run: docs/PUBLIC_READINESS.md section 7.
- **Sealed calls on devnet:** none. The worker refuses to start on devnet while the program is
  upgradeable (D77, D78 f).
- **Chaos covers only the commit path in real processes.** Reveal, resolve and unresolvable
  recovery are covered by the in-memory tests and the rehearsal; a 1 h horizon does not fit a
  chaos trial.
- **`/healthz`, `/readyz` and the ops summary** belong to the API (M5).
- **`claim_ids`** is empty in every sealed call (D78 e).
