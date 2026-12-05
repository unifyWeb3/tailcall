# Claim ledger addendum, 2026-12-05: candidate order

Made under freeze rule 2 of `docs/CLAIM_LEDGER.md`, before any `commit_call` (none has landed; the
Anchor program, M3, has not been started). It restores evaluability; it is not made for model
skill. `docs/CLAIM_LEDGER.md` is unchanged.

## Change

Which eligible candidates the worker analyses in a tick. The universe, the eligibility checks
(section 3), the gates and the rules are unchanged.

- Before: candidates that passed the universe pre-filter were ordered by `reserve_in_usd`,
  largest first, and the first `SHADOW_MAX_CANDIDATES` (default 3) were analysed.
- After: the same eligible set is put in a seeded random order and the first
  `SHADOW_MAX_CANDIDATES` are analysed. Procedure:
  1. Sort the eligible candidates by pool address (so the order depends only on the set and the
     seed, not on the API's order).
  2. Seed = the tick's start minute: `floor(tick_start_ms / 60000)` as an unsigned 32-bit integer.
  3. Shuffle with Fisher–Yates driven by mulberry32 seeded with that value (`seededRng` in
     `packages/data/src/clock.ts`; `seededShuffle` and `orderSeedOf` in `apps/worker/src/scout.ts`).
     The worker receives the RNG by injection, so tests replay any tick.
  4. Every tick records its seed (`tick_log.order_seed`), so the order is reproducible from the
     eligible set and the tick time.

## Reason

Evaluability of NO_CRASH_1H. C1 and C5 need at least 30 resolved calls of a rule and at least
5 YES and 5 NO outcomes. Ordering by liquidity picks the deepest pools in the universe, which are
the least likely to lose half their price within an hour, so NO_CRASH would be expected to resolve
YES nearly always and might never reach 5 NO outcomes in the week. A random order samples the
whole eligible set, so the outcome mix reflects the universe the claim is about.

## Evidence

- The selection effect is structural: the order was a deterministic function of reserve size
  (`apps/worker/src/scout.ts` before this change, commit `29d04ea`).
- Measured so far: one shadow NO_CRASH call resolved (2026-12-05 02:31 UTC), outcome NO. That is
  too few to measure a base rate; the shadow run from 2026-12-07 reports per-rule base rates under
  the new order (`pnpm shadow:report`), as freeze rule 5 requires.
- The change does not depend on any forecast or outcome: the seed is the tick time, and the
  eligible set is fixed before any model call.
