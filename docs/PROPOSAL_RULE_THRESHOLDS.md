# Proposal: a new rule_id when a rule's base rate is near 0 or 1 (not applied)

Status: **proposed, not applied.** Nothing here changes a rule, a gate or the claim ledger. It
becomes a change only through a human decision and a dated claim ledger addendum, both before the
first sealed call (freeze rule 2 of docs/CLAIM_LEDGER.md).

## Why

A claim is evaluable only with at least 30 resolved calls and at least 5 YES and 5 NO outcomes
(docs/CLAIM_LEDGER.md section 4). A rule whose YES share sits near 0 or 1 rarely produces the
minority outcome, so its claim may stay "not evaluable" however well the model does. Early probe
data already points that way for LP_HOLD_1H (3 of 3 YES as of 2026-12-06 03:28 UTC, far too few
to act on). The only reason for this change would be evaluability. Model skill is never a
reason: the threshold is chosen from base rates measured with the constant forecaster or with
outcomes alone, never from how well the model's p scored.

## Trigger

For a rule with n ≥ 30 resolved calls in the probe shadow (D67) or the full shadow, if the Wilson
95% interval of its YES share lies entirely outside 10–90% (its upper bound under 10%, or its
lower bound over 90%). `pnpm data:report` evaluates this in its "Threshold check" section.

## The change it would make

- **A new rule_id**, appended (rule_ids are append-only, docs/HASHING.md). The existing rule_id
  keeps its definition and is no longer used for new calls. A rule_id is never redefined.
- **Only the threshold parameter changes**: the `threshold_param` of the call bytes (its unit
  set by the rule_id). The window, the horizon, the reference candle and the void rules stay as
  they are:
  - LP_HOLD_1H: the removal threshold (USD 5,000 today). A base rate near 100% YES means removals
    rarely reach it: lower it.
  - NO_CRASH_1H: the crash depth (a low under 50% of the reference close today). A base rate near
    100% YES means crashes of that depth are rare: make the depth shallower.
- **How the new threshold is chosen**: the value whose shadow YES share is closest to 50%, from a
  small fixed set of candidates registered in the addendum (for example USD 1,000 / 2,500 / 5,000 /
  10,000; depth 30% / 40% / 50% / 60%). This needs, at resolution time, the outcome under each
  candidate threshold, stored as our own outcome bits per call (no Coingecko value). The resolver
  does not record these today. Recording them would be a shadow-only change, also needing a
  decision.

## What it costs

- The rules on chain and in the ledger change before the first seal, so the README, the UI and the
  claim text must name the new rule.
- Shadow outcomes under the old threshold do not count toward the new rule's B1. The new rule
  starts from 5000 bps, per the ledger.
- Little time remains: the first seal is planned for 2026-12-09 or soon after, and 30 resolved calls
  per rule may not exist by then. If the trigger cannot be evaluated in time, the rules stay as
  registered.
