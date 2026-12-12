# README claims audit (repository flip and build prompt section 16)

Rule (human instruction 2026-12-06; D72): every claim in the README points to the code or the
test that makes it true. A claim with neither is removed or rewritten as a plan ("comes in M5").
Run this audit at the flip (docs/PUBLIC_READINESS.md section 3) and again in the final audit
(build prompt section 16, step 6), and record the date and commit. List every README claim with
its file.

Draft 2026-12-06 (commit after `9fae43e`); updated 2026-12-12 for the check-page restyle.
"Code" means the claim holds by construction there;
"test" names the test that checks it. An open status blocks the flip.

| README claim | Code | Test | Status |
|---|---|---|---|
| "Powered by CoinGecko" with link at the top | packages/core/src/attribution.ts | packages/core/test/terms.test.ts (spelling) | ok |
| One CoinGecko key, used only by this worker | packages/data/src/config.ts (single `COINGECKO_API_KEY`) | packages/data/test/config.test.ts; scripts/secret-scan.mjs | ok |
| Fetch only Solana on-chain endpoints and `/key`; any other endpoint refused before sending | packages/data/src/client.ts `endpointAllowed` (checked in `get`), packages/agent/src/endpoints.ts | packages/data/test/client.test.ts "sends only Solana on-chain endpoints and /key…" | ok |
| Raw responses gzip + AES-256-GCM, HMAC file names | packages/data/src/evidenceStore.ts, packages/core/src/keys.ts | packages/data/test/evidence.test.ts "encrypts at rest, names files by HMAC" | ok |
| Raw responses purged after 24 h; every tick purges | packages/data/src/evidenceStore.ts, apps/worker/src/tick.ts | evidence.test.ts "keeps payloads younger than 24 h…"; shadow.test.ts "…purges at 24 h" | ok |
| Cards and LLM content nulled after 24 h; watchlist and LP keys deleted | packages/data/src/db.ts `purgeDerived` | apps/worker/test/shadow.test.ts "…purges at 24 h" | ok (confirm it covers each table) |
| Probe store `data/probe/` and live store `data/live/` under the same purge | packages/data/src/purgeStores.ts (called by `pnpm purge`), apps/worker/src/main.ts, apps/worker/src/live/run.ts (every live tick purges through the shadow tick) | packages/data/test/evidence.test.ts "pnpm purge's purgeStores clears payloads older than 24 h in data/, data/probe/ and data/live/…" | ok |
| Nothing in `data/` is committed | .gitignore | PUBLIC_READINESS section 2 history check | ok |
| Token names stripped of control characters, never sent to a model | packages/agent/src/untrusted.ts, packages/agent/src/prompts.ts | packages/agent/test/pipeline.test.ts "hostile token text never reaches any model prompt (D55)" | ok |
| Check page: values next to the attribution; evidence cards name the endpoint and fetch time | apps/web/public/app.js `renderFeatures`, apps/web/src/check.ts (temporary store) | browser check with a mocked API (docs/PUBLIC_READINESS.md, Submission readiness); no committed browser test | ok for the check page; a stored-card expiry UI is not built |
| Risk policy and guardrail: 75/60/45% thresholds, pass links, blocked action, receipt keys | apps/web/public/app.js `POLICIES`, `policyEvaluation`, `renderActions`, `guardrailReceipt` | browser check with a mocked API (docs/PUBLIC_READINESS.md, Submission readiness); no committed browser test | ok (code) |
| Receipt integrity: `receiptSha256` over the canonical core; `pnpm verify:receipt` recomputes calibration, decision and hash, refusing mismatches | apps/web/src/check.ts `receiptCanonical`, `receiptHash`, `toResult`; apps/web/public/app.js `guardrailReceipt`; scripts/verify-receipt.mjs | `apps/web/test/receipt.test.ts` (hash determinism, toResult stamp, verifier subprocess accept/refuse) | ok (code+test) |
| Share card PNG of a check result | apps/web/public/app.js `shareCardLines`, `downloadShareCard` | covered by the same browser check as the receipt row when exercised; canvas drawing is not unit-tested | ok (code) |
| `ledger/shadow-spread.json` fields; no pool or token | apps/worker/src/report.ts `buildSpreadLedger` | apps/worker/test/shadow.test.ts (D70 raw p and B1 test) | ok |
| Devnet: commitment over our own bytes; evidence-hash fields zero | packages/core/src/evidence.ts, packages/core/src/config.ts | packages/core/test/core.test.ts "writes zeros unless publishing is enabled" | ok (program itself is M3) |
| Paid API returns our own fields only; never proxies | packages/core/src/paidApi.ts | packages/core/test/terms.test.ts | ok (API is M6) |
| `pnpm recheck`: one outcome re-derived with the user's key, nothing kept; `SKIPPED (no key)` exit 3 | apps/worker/src/cli/recheck.ts (resolver shared with the worker) | manual runs on devnet rehearsal calls (docs/PROGRESS.md M5); the resolution rules: packages/core/test resolve tests | ok (no automated test of the CLI itself) |
| `pnpm verify`: records against Call accounts, recomputed commitments, counters, results.json byte for byte | packages/chain/src/ledgerCheck.ts, packages/chain/src/cli/verify.ts | apps/worker/test/live.test.ts "verify checks (M5)…" | ok |
| results.json: BSS vs B1, seeded bootstrap, `w`, `bss_shrunk` | packages/core/src/results.ts | packages/core/test/results.test.ts (hand-computed example) | ok |
| Lineage: gates, skeptic, verifier | packages/agent/src/gates.ts, pipeline.ts, verifier.ts | pipeline.test.ts, verifier.test.ts | ok |
| Lineage: sender-bound commitments, checked on chain by `programs/tailcall`, on devnet as `3E23…cKB` | programs/tailcall/src/lib.rs `reveal_call`, packages/core/src/commitment.ts | programs/tailcall/tests/program.rs "copy_attack…", "hashing_matches_the_published_vectors"; packages/chain/test/program.test.ts; packages/core/test/vectors.test.ts | ok; deployed 2026-12-06, bytes equal the tested build (docs/PROGRESS.md M3) |
| Lineage: claim ledger, addenda, decision log | docs/CLAIM_LEDGER.md, addenda, docs/DECISIONS.md | n/a (documents) | ok |
| Lineage: Hindsight credibility weight defined in the claim ledger | docs/CLAIM_LEDGER.md section 4 | n/a until M5 computes it | ok; "the scoring script shows it beside each result" is added only once M5 does (D72) |
| Licence: MIT, our code only | LICENSE | n/a | ok |
