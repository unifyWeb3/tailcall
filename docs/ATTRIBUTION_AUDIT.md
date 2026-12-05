# Attribution audit (M6, M7, final audit section 16)

Basis: API Terms 4.3, and the Coingecko team input of 2026-12-05 (c): show "Powered by CoinGecko"
wherever the data appears (docs/TERMS.md). Strings: `packages/core/src/attribution.ts`. This file
is the checklist; each row names the check that enforces it. Re-run it at M6, at the M7 freeze
and in section 16 step 6, and record the result with the date.

Rule: a surface that shows any Coingecko-sourced value (a market value, a feature, a claim built
on one, a token name or symbol relayed by Coingecko, an outcome resolved from Coingecko data) shows
"Powered by Coingecko" with a link to https://www.coingecko.com/en/api/, legible, font size at
least 10 px, and with no suggestion of endorsement.

| Surface | Milestone | Shows Coingecko-sourced values | Requirement | Enforced by | Status 2026-12-05 |
|---|---|---|---|---|---|
| Card (JSON) | M2 | yes (features, claims, token name) | `attribution` field with both lines | pipeline test "terms: every card that carries a Coingecko-derived value…" | passing |
| UI: Live page | M5/M6 | yes (pool, scanner feed, gate failures) | footer and next to each data panel | `attributionProblems(html)` on the rendered page (`packages/core/src/attributionCheck.ts`) in the UI's page tests | not built |
| UI: Call detail incl. evidence drawer | M5/M6 | yes (claims, evidence values while cached) | footer and in the drawer | same | not built |
| UI: Ledger page | M5/M6 | yes (outcomes resolved from Coingecko data) | footer | same | not built |
| UI: Ops page | M5/M6 | no Coingecko values (heartbeat, credits used) | footer (every page carries it) | same; footer is in the shared layout | not built |
| UI: How it works | M5/M6 | no | footer (every page) | shared layout | not built |
| Paid API `GET /api/v1/calls/:id` (preview and full) | M6 | outcome only (resolved from Coingecko data); never a Coingecko field | `attribution` + `notice` fields and the `X-Data-Attribution` header | `paidCallBody` / `paidCallHeaders` (`packages/core/src/paidApi.ts`); tests in `packages/core/test/terms.test.ts` | contract tested; endpoint not built |
| Free API `/api/calls`, `/api/ledger`, `/api/ops` | M6 | outcomes, aggregates | attribution field and header on every response | same helpers; API tests must call `assertOwnFieldsOnly` and check the header | not built |
| 402 payment-required response | M6 | no | header (every response) | API test | not built |
| README top | M7 | yes (describes results built on Coingecko data) | "Powered by Coingecko" line with link in the first screen | manual check at M7 | README has only the "Data and terms" section so far |
| README results section | M7 | yes (outcome base rates, Brier) | attribution line beside the numbers | manual check at M7 | not written |
| Demo video | M7 | yes (UI pages on screen) | attribution visible in every shot that shows data, and in the end card | manual frame check at M7 | not recorded |
| Submission text | M7 | yes | "Powered by Coingecko" with link; no implied endorsement | manual check against the submission form at M7 | not written |
| `worker report` / `docs/PROGRESS.md` shadow aggregates | M2 | outcome base rates from Coingecko data | attribution line in PROGRESS where the numbers appear | manual | to add at M7 with the README numbers |

Open question for the team (TERMS input d): the team writes "CoinGecko"; our string is
"Powered by Coingecko API", the API Terms' spelling. The checks accept either casing.
