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

## Selection rule (fixed; refined 2026-12-06)

Refined by human ruling on 2026-12-06, replacing the first version committed in 581dc36 (probe band
20–80%, no cross-check). **Data at the time of the refinement:** the resolver had recorded grid
outcomes for 2 probe calls and 0 full-shadow calls since 04:33 UTC. Their values were not inspected
before this text was committed, and 2 is far below the n ≥ 30 the rule needs.

Two sources, both outcome base rates only:

- **Probe shadow** (constant forecaster, D67). Its sample is chosen by the deterministic gates
  only, so no model judgement shapes which pools are counted. This is the primary source.
- **Full shadow** (LLM pipeline). Its sample is what sealed calls will look like after the skeptic
  and grounding filters. It is used as a cross-check of the point base rate only.

For each rule:

1. **Probe band.** Take the grid value **closest to the current threshold** whose probe base rate
   is **between 30% and 70%** (inclusive) **with probe n ≥ 30**.
2. **Cross-check.** If the full shadow has **≥ 10 resolved calls** of the rule carrying grid
   outcomes, its **point base rate** at that value must be **between 15% and 85%** (inclusive). If
   not, move **one grid step toward 50%** and re-check the full shadow's point base rate there.
   Repeat until it holds. "Toward 50%" means the neighbour that lowers the YES rate when the rate is
   above 85% (LP_HOLD_1H: a lower cap; NO_CRASH_1H: a higher floor), and the neighbour that raises
   it when the rate is below 15%. With fewer than 10 full-shadow calls, the cross-check does not
   apply and step 1's value stands.
3. **Fallback.** If no value qualifies in step 1, or the cross-check runs off the end of the grid,
   take the grid value whose **probe** base rate is **closest to 50%**. A tie goes to the value
   closer to the current threshold.
4. If the value chosen is the current threshold, nothing changes.

Distances to the current threshold are unique on both grids, so step 1 has no ties. No p, Brier
score, skill score, veto or grounding rate is an input. The data report shows the skeptic-veto and
grounding-failure rates per rule beside the selection, so the filtering effect on sealed calls is
visible, but they do not enter it. The selection is input to a human decision, not an automatic
change. `pnpm data:report` computes it and shows both n.

## A change, if decided

- **A new rule_id**, appended (rule_ids are append-only, docs/HASHING.md). The old rule_id keeps its
  definition and is not used for new calls. A rule_id is never redefined.
- **Named by its threshold**: `LP_HOLD_1H_CAP<usd>` (for example `LP_HOLD_1H_CAP2500`, threshold_param
  250000 US cents) or `NO_CRASH_1H_FLOOR<percent>` (for example `NO_CRASH_1H_FLOOR70`, threshold_param
  7000 bps).
- **Registered by a dated addendum before the first sealed call.** After the first seal, no change.
- Shadow outcomes do not count toward the new rule's B1, which starts at 5000 bps per the ledger.
