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

## M2: agent core and shadow runner (in progress)

- LLM structured-output smoke test (`pnpm llm:smoke`, 2026-12-04 21:12 UTC), model
  `minimaxai/minimax-m3.1-flash` at `integrate.api.nvidia.com`, temperature 0:

  | Mode | HTTP | Schema-valid | Exact answer | Latency |
  |---|---|---|---|---|
  | `json_schema` (strict) | 200 | yes | yes | 55.2 s |
  | `nvext.guided_json` | 400 (unknown field) | no | no | 39.6 s |
  | `json_object` | 200 | yes | yes | 45.2 s |
  | prompt only | 200 | yes | yes | 43.4 s |

  About 300 prompt and 20 completion tokens each; no `<think>` blocks. Latency is the risk (D41).
- Done so far: LLM client (`packages/agent/src/llm.ts`), schemas for pool lists, token info,
  top holders and trades, DB migration 2 (cards, LLM log, shadow calls, LP events seen,
  abstentions, heartbeat) and the 24 h purge of cards and LLM transcripts.
- Not done yet: featurizer, planner, analyst, verifier, skeptic, gates, resolvers, injection
  tests, shadow runner, sample cards.
