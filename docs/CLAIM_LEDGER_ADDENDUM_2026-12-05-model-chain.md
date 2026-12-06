# Claim ledger addendum, 2026-12-05: model chain

Made under freeze rule 2 of `docs/CLAIM_LEDGER.md`, before any `commit_call` (none has landed; the
Anchor program, M3, has not been started). Reason: recheckability. Each sealed call must name the
model that produced it, and the set of models that may produce calls is fixed in advance. It is not
made for model skill. `docs/CLAIM_LEDGER.md` and the earlier addendum are unchanged.

## The chain (D68)

`LLM_MODELS`, tried in this order:

| Order | Descriptor | `model_id_hash` (sha256 of the descriptor's UTF-8 bytes) |
|---|---|---|
| 1 | `minimaxai/minimax-m3.1-flash` | `b8d5530c2c532deb6e94ba71402abeecfa1c84dac47d5849bf2420c5c0553810` |
| 2 | `nvidia/nemotron-3.5-lightning-30b-a3b#{"chat_template_kwargs":{"enable_thinking":false}}` | `0ca67e453838b67213f77eb1a1a408e4a0db95a04cdb74a6698736f992ddd9f0` |

Endpoint: the NVIDIA OpenAI-compatible endpoint (`integrate.api.nvidia.com/v1`). A descriptor is
the model id, followed by `#` and the canonical JSON of any fixed request options when the model
has some (`packages/agent/src/models.ts`). Hashes were computed by the code
(`modelDescriptor`, `modelIdHashHex`), not typed. Probe calls (D67, never sealed) carry
`constant-5000`.

## Rules

1. Each LLM request goes to the first model whose circuit breaker admits it. It moves to the next
   model on a timeout (45 s per call), a network failure, HTTP 429 or 5xx, or an answer with no
   content. HTTP 400 does not move it.
2. One candidate's steps share a forward-only position in the chain: after a fallback, its later
   steps never go back to an earlier model.
3. Breaker per model: 3 consecutive failures open it for 10 minutes, then one half-open probe.
4. A call's `model_id_hash` is the hash of the descriptor of the model that produced the analyst
   run its p came from. Passing analyst runs from different models are never combined: no call.
5. If every model fails, the analyst has no valid answer and the grounding gate fails: the
   candidate abstains. No call is made without a model.
6. One-tick-per-process worker (`--once`, the Actions shape; D69): breakers are restored from the
   tick state at the start of the tick. Each model gets an 8 s health probe; a failed probe opens
   that model's breaker. If no model passes, the tick abstains without scouting. No new candidate
   starts after 4 minutes of the tick.

The chain, the descriptors and these rules are frozen at the first sealed call.
