# Claim ledger addendum, 2026-12-06: model chain, per-model timeout

Made under freeze rule 2 of `docs/CLAIM_LEDGER.md`, before any `commit_call` (none has landed).
Reason: recheckability. The timeout decides when the chain gives up on a model and which model
produces a call, so it is fixed in advance. It is not made for model skill. `docs/CLAIM_LEDGER.md`
and the earlier addenda, including docs/CLAIM_LEDGER_ADDENDUM_2026-12-05-model-chain.md, are
unchanged; this file amends rule 1 of the latter.

## Change

Per-call timeout, per model (human ruling 2026-12-06, point 2):

| Model | Per-call timeout |
|---|---|
| `minimaxai/minimax-m3.1-flash` | 60 s (was 45 s) |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 45 s (unchanged) |

Evidence: minimax's analyst p95 was 42.1 s on 2026-12-06 (D73), so 45 s would cut its slowest
answers and hand those calls to Nemotron.

## Unchanged

- The descriptors and `model_id_hash` values. The timeout is not sent to the model and is not part
  of a descriptor.
- The `--once` health probe (8 s per model), the breaker (3 failures, 10 minutes, then one half-open
  probe) and the 4-minute tick budget. The budget stops new candidates from starting; it never cuts
  a candidate that has started.

Code: `MODEL_TIMEOUT_MS` in packages/agent/src/models.ts; test: packages/agent/test/chain.test.ts
"per-model timeout".
