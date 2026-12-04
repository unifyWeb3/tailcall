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
