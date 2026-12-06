# Rule thresholds: candidate grid and selection rule

Status (2026-12-06): the **grid and the selection rule below are fixed now, before any grid data
accrues** (human ruling 2026-12-06, point 1). The resolver records, for every resolved call, the
outcome under each grid value. **No rule changes from this document by itself:** a change becomes a
new rule_id, registered by a dated claim ledger addendum before the first sealed call (freeze rule
2 of docs/CLAIM_LEDGER.md). The registered rules and docs/CLAIM_LEDGER.md are unchanged.

## Why

A claim is evaluable only with at least 30 resolved calls and at least 5 YES and 5 NO outcomes
(docs/CLAIM_LEDGER.md section 4). A rule whose YES share sits near 0 or 1 rarely produces the
minority outcome, so its claim may stay "not evaluable" however well the model does. The only reason
for a change is evaluability. **Only outcome base rates may inform the choice, never model skill**:
no p, Brier score or skill score is an input.

## The grid (fixed)

Recorded per resolved call, probe shadow and full shadow, as booleans only (1 = YES under that
value). No Coingecko value is stored, only our own outcome bits.

| Rule | Parameter | Grid values | Current registered value |
|---|---|---|---|
| LP_HOLD_1H | removal cap, USD (YES iff gross USD removed in the window < cap) | 500, 1000, 2500, 5000 | 5000 |
| NO_CRASH_1H | retention floor, % of P0 (YES iff min low in the window ≥ floor × P0) | 50, 60, 70, 80, 90 | 50 |

Everything else in each rule is unchanged: window, horizon, reference candle, paging, and the void
rules. Grid outcomes are recorded only for calls whose registered outcome is resolved (not
Unresolvable). For those, every grid value is determinable. For LP_HOLD_1H, every cap is at most
the registered USD 5,000: a NO at 5,000 is a NO at every cap, and a YES means the history was read
back to t0. For NO_CRASH_1H, a resolved call has its whole window.

## Selection rule (fixed)

Base rates come from the **probe shadow** (constant forecaster, D67). Its sample is chosen by the
deterministic gates only, so no model judgement (skeptic veto, grounding) shapes which pools are
counted. The full shadow's grid base rates are reported beside it, for information only.

For each rule, with n = resolved probe calls of that rule carrying grid outcomes:

1. Take the grid value **closest to the current threshold** whose YES base rate is **between 20%
   and 80%** (inclusive) **with n ≥ 30**.
2. If none qualifies, take the grid value whose base rate is **closest to 50%**. A tie goes to the
   value closer to the current threshold.
3. If the value chosen is the current threshold, nothing changes.

Distances to the current threshold are unique on both grids, so step 1 has no ties. The selection is
input to a human decision, not an automatic change. `pnpm data:report` computes it and shows n with
it. A selection from fewer than 30 calls is marked as such.

## A change, if decided

- **A new rule_id**, appended (rule_ids are append-only, docs/HASHING.md). The old rule_id keeps its
  definition and is not used for new calls. A rule_id is never redefined.
- **Named by its threshold**: `LP_HOLD_1H_CAP<usd>` (for example `LP_HOLD_1H_CAP2500`, threshold_param
  250000 US cents) or `NO_CRASH_1H_FLOOR<percent>` (for example `NO_CRASH_1H_FLOOR70`, threshold_param
  7000 bps).
- **Registered by a dated addendum before the first sealed call.** After the first seal, no change.
- Shadow outcomes do not count toward the new rule's B1, which starts at 5000 bps per the ledger.
