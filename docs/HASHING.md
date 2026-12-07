# Hashing and commitment specification

Everything needed to recompute Tailcall's hashes without our code. The test
`packages/core/test/vectors.test.ts` parses the JSON block at the end of this file and recomputes
every value with the production code, so this document cannot drift from the implementation.
The vectors were also checked against an independent Python implementation (stdlib `hashlib`,
`hmac`, `struct`) on 2026-12-04.

All hashes are SHA-256. Hex is lowercase. Integers are little-endian. No floating-point number
is ever hashed: probabilities are basis points, thresholds are integers in a unit fixed by the
rule, times are Unix seconds (i64).

## 0. Terms-safe mode (what is and is not published)

Until `docs/TERMS.md` records a written yes from Coingecko, **no hash or Merkle root of Coingecko
data is published** in git, on chain or through any API (build prompt directive 5). Concretely:

- The on-chain commitment (section 5) covers **our own call bytes only**: pool, rule, window,
  probability, model id, gate results and claim template ids. No Coingecko value is inside it.
- `evidence_root`, `evidence_count` and `resolution_evidence_hash` exist in the program's account
  layout but are written as zeros while `PUBLISH_EVIDENCE_HASHES` is not `true`
  (`packages/core/src/config.ts`; any value other than `true`, `false` or empty is an error).
- Sections 1–2 (canonical JSON, evidence records, Merkle tree) are internal integrity checks over
  the private, encrypted evidence cache, which is purged after 24 hours.

## 1. Canonical JSON

RFC 8785 (JCS): object keys sorted by UTF-16 code units, no whitespace, strings escaped as
`JSON.stringify` does, numbers in ECMAScript shortest form (`-0` → `0`, `1e30` → `1e+30`).
Non-finite numbers are rejected. Implementation: `packages/core/src/jcs.ts`.

## 2. Evidence records and Merkle tree (internal only; see section 0)

An evidence record is the extract of one response:

| Field | Type | Meaning |
|---|---|---|
| `v` | 1 | record version |
| `evidence_id` | string | `ev_` + 16 hex chars, id of the cached response |
| `provider` | `key` \| `keyless` \| `replay` \| `x402` | how it was fetched |
| `endpoint` | string | endpoint template, e.g. `/onchain/networks/{network}/pools/{address}` |
| `params` | object of strings | path and query params; never the API key (it travels in a header) |
| `status` | integer | HTTP status |
| `fetched_at` | string | ISO-8601 UTC with milliseconds |
| `values` | object | RFC 6901 JSON pointer → scalar at that pointer. Numbers become their ECMAScript string form; objects and arrays are refused |

`leaf = sha256(0x00 || JCS(record))`, `node = sha256(0x01 || left || right)`. Leaves keep the order
in which evidence was gathered. An odd node at any level is promoted unchanged (never paired with
itself, which would let two leaf lists share a root). An empty set has no root. A proof is the
list of siblings bottom-up with their side; a promoted level adds no step.

## 3. call_id

`call_id = u64_le(sha256("tailcall/v1/call-id" || agent(32) || pool(32) || rule_id(1) || window_start(i64 LE))[0..8])`

Deterministic, so a retried commit after a crash derives the same PDA and fails as a duplicate
instead of creating a second call. `window_start` = `t0`.

## 4. Canonical call bytes (99 bytes)

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | version = 1 |
| 1 | 1 | rule_id (append-only registry below) |
| 2 | 32 | pool address |
| 34 | 8 | t0, i64 LE: Unix seconds, minute-aligned, start of the outcome window |
| 42 | 8 | horizon_ts, i64 LE: t0 + the rule's horizon |
| 50 | 2 | p_bps, u16 LE: probability of YES, 100..9900 |
| 52 | 4 | threshold_param, u32 LE: must equal the rule's registered value; unit set by rule_id |
| 56 | 32 | model_id_hash: sha256 of the UTF-8 bytes of our model descriptor string: the model id, plus `#` and the canonical JSON of its fixed request options when it has some (D68, docs/CLAIM_LEDGER_ADDENDUM_2026-12-05-model-chain.md). Not Coingecko data |
| 88 | 2 | gate_bits, u16 LE: gates that ran and passed (`packages/core/src/rules.ts`) |
| 90 | 1 | claim_count, 0..8 |
| 91 | 8 | claim template ids (ours, docs/CLAIM_REGISTRY.md), u8 each, strictly ascending, 1..255, zero-padded |

Rule registry (append-only: an id is never reused or renumbered; the 24h horizon was cut before
an id was assigned):

| rule_id | Name | Horizon | threshold_param | Unit |
|---|---|---|---|---|
| 1 | `LP_HOLD_1H` | 3600 s | 500000 | US cents: gross LP removal in the window must stay below this ($5,000) |
| 2 | `NO_CRASH_1H` | 3600 s | 5000 | basis points of the reference price (50%) |

The exact resolution rules are pre-registered in `docs/CLAIM_LEDGER.md`.

## 5. Commitment

`commitment = sha256("tailcall/v1/commit" || agent(32) || call_id(u64 LE) || canonical_call_bytes(99) || salt(32))`

The agent public key inside the preimage is what stops agent B from copying agent A's
commitment: B can commit A's hash, but no preimage containing B's key reproduces it, so B can
never reveal it.

## 6. Salt

`salt = HMAC-SHA256(salt_key, call_id as u64 LE)`. Deterministic per call, secret until reveal, and
never stored: any tick that knows `LEDGER_KEY` can rederive it.

## 7. Sub-keys of LEDGER_KEY

`LEDGER_KEY` is 32 bytes (64 hex chars) and is never used directly. Each purpose gets its own key:
`HKDF-SHA256(ikm = LEDGER_KEY, salt = empty, info = label, length = 32)` (RFC 5869; an empty salt
means 32 zero bytes).

| Label | Used for |
|---|---|
| `tailcall/v1/key/salt` | commitment salts (section 6) |
| `tailcall/v1/key/encryption` | AES-256-GCM encryption at rest of cached payloads and sealed call bytes |
| `tailcall/v1/key/cache-name` | private cache file names: `HMAC-SHA256(cache_name_key, body)`, so not even the private cache holds a plain hash of Coingecko data |

Key fingerprint: `ledger/key-fingerprint.json` holds the first 4 bytes (hex) of
`HMAC-SHA256(LEDGER_KEY, "tailcall/keyid/v1")`. Every worker start compares it and refuses to run
on a mismatch, so a lost or swapped key cannot strand open calls silently. For the test key
(32 × 0x05) it is `b63f655d` (checked against Python's `hmac`).

## 8. Brier score in fixed point

Specified as `brier_e8 = (p_bps·10^4 − outcome·10^8)^2 / 10^8`, where 10^8 represents 1.0.
Since `p_bps·10^4 − outcome·10^8 = 10^4·(p_bps − outcome·10^4)`, the square is an exact multiple
of 10^8 and the division never rounds: `brier_e8 = (p_bps − outcome·10^4)^2`. With p in
[100, 9900] the range is [10^4, 9.801·10^7]. Fits in u64; the program accumulates in u128.

## 9. Test vectors

Agent = 32 bytes of 0x01, pool = 0x02, `LEDGER_KEY` = 0x05. Merkle leaves are
`sha256(0x00 || utf8(s))` for s in a..e. The record uses a synthetic pool address and synthetic
values; no Coingecko response appears in this file.

<!-- vectors:begin -->
```json
{
  "jcs": {
    "input": {
      "1": 0,
      "b": 2,
      "a": [
        1,
        "x",
        null,
        true
      ],
      "é": "0.5",
      "z": {
        "y": 1e+30,
        "x": 1e-7
      }
    },
    "canonical": "{\"1\":0,\"a\":[1,\"x\",null,true],\"b\":2,\"z\":{\"x\":1e-7,\"y\":1e+30},\"é\":\"0.5\"}"
  },
  "record": {
    "input": {
      "v": 1,
      "evidence_id": "ev_0000000000000001",
      "provider": "key",
      "endpoint": "/onchain/networks/{network}/pools/{address}",
      "params": {
        "network": "solana",
        "address": "SyntheticPool1111111111111111111111111111111",
        "include_composition": "true"
      },
      "status": 200,
      "fetched_at": "2026-12-06T12:00:00.000Z",
      "values": {
        "/data/attributes/quote_token_balance": "1087.19",
        "/data/attributes/base_token_price_usd": "0.00256"
      }
    },
    "leaf": "a833297cc3b8878e455c88927429cbf72c9b48f35985bcfcd8ce874e2813e527"
  },
  "merkle": {
    "leaf_inputs_utf8": [
      "a",
      "b",
      "c",
      "d",
      "e"
    ],
    "root_1": "022a6979e6dab7aa5ae4c3e5e45f7e977112a7e63593820dbec1ec738a24f93c",
    "root_2": "b137985ff484fb600db93107c77b0365c80d78f5b429ded0fd97361d077999eb",
    "root_3": "36642e73c2540ab121e3a6bf9545b0a24982cd830eb13d3cd19de3ce6c021ec1",
    "root_5": "fe14a5426fbd70c0fa73f52342afed0da0bd23c4838662ccf6b88a3070ead97b",
    "proof_5_index_4": [
      {
        "side": "left",
        "hash": "33376a3bd63e9993708a84ddfe6c28ae58b83505dd1fed711bd924ec5a6239f0"
      }
    ]
  },
  "keys": {
    "ledger_key_hex": "0505050505050505050505050505050505050505050505050505050505050505",
    "salt_key_hex": "b322bd931b4903172c6d953636680155fc2c14331d0f22aefd4382d958ec6eac",
    "encryption_key_hex": "d920a0089b465299b172221deb110c654de7f5bc3c2d834cf6a55bf0ab81a81c",
    "cache_name_key_hex": "7a0a5352384e3ed63dc557f640d8c197201dad17880f71049770b0c0477b19db",
    "cache_name_of_utf8_hello": "4c1b5ed8a307b63a9aeaaabca1b96dcc242ba923331115c0f8bed02a9ab95c1e"
  },
  "call": {
    "agent_hex": "0101010101010101010101010101010101010101010101010101010101010101",
    "pool_hex": "0202020202020202020202020202020202020202020202020202020202020202",
    "window_start": "1796396400",
    "call_id": "11814523718063777106",
    "t0": "1796396400",
    "horizon_ts": "1796400000",
    "rule_id": 1,
    "p_bps": 8200,
    "threshold_param": 500000,
    "model_id_utf8": "synthetic-model/v1",
    "gate_bits": 1023,
    "claim_features": [
      "reserve_usd",
      "mint_authority",
      "lp_1h_removed_usd"
    ],
    "claim_ids": [
      1,
      25,
      41
    ],
    "salt_hex": "93fae9d574360e7a174d42e986bfde12df1d87bd85bc42898799941f11b22f85",
    "canonical_call_bytes_hex": "0101020202020202020202020202020202020202020202020202020202020202020270d5126b0000000080e3126b00000000082020a10700d8f22105bc47a7049438bc83bb6208110770eb4204ffd213352d0fd9d003fb7cff03030119290000000000",
    "commitment_hex": "8311973e0e481dc68e66b860e8707e45ddc2889e208563363ddd55bc366a4d6d"
  },
  "brier_e8": [
    {
      "p_bps": 8200,
      "outcome": true,
      "brier_e8": "3240000"
    },
    {
      "p_bps": 8200,
      "outcome": false,
      "brier_e8": "67240000"
    },
    {
      "p_bps": 100,
      "outcome": true,
      "brier_e8": "98010000"
    },
    {
      "p_bps": 5000,
      "outcome": false,
      "brier_e8": "25000000"
    }
  ]
}
```
<!-- vectors:end -->

## 10. The on-chain program (`programs/tailcall`, M3)

Program id `3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB` (devnet only; a new Tailcall key).
Anchor 1.2.2. Integers little-endian; instruction data is the Anchor discriminator
(`sha256("global:<name>")[0..8]`) followed by Borsh arguments.

| Account | Seeds | Fields |
|---|---|---|
| `Agent` | `["agent", authority]` | authority, resolver, name (≤ 32 bytes), calls_committed, calls_revealed, calls_resolved, calls_unresolvable, brier_sum_e8 (u128), wins, last_commit_slot, bump |
| `Call` | `["call", agent PDA, call_id u64 LE]` | agent, call_id, commitment, evidence_root, evidence_count, rule_id, t0, horizon_ts, committed_ts, committed_slot, status, p_bps, outcome (Option<bool>), resolution_evidence_hash, reason_code, revealed_ts, final_ts, bump |

`authority` is the agent's signing key; it is the `agent` inside call_id (section 3) and the
commitment (section 5). Status moves only Committed → Revealed → Resolved | Unresolvable.

| Instruction | Signer | Checks |
|---|---|---|
| `init_agent(name, resolver)` | authority | name 1–32 bytes; `init` on the Agent PDA |
| `commit_call(call_id, commitment, evidence_root, evidence_count, rule_id, horizon_ts)` | authority | rule_id in the registry (section 4); t0 = horizon_ts − the rule's horizon is minute-aligned; **chain time ≤ t0** (D28), which also puts horizon_ts in the future; t0 − chain time ≤ 900 s; `init` on the Call PDA, so a second commit of a call_id fails. Stores chain time and slot; `calls_committed` += 1 |
| `reveal_call(call_id, canonical_call_bytes, salt, p_bps)` | anyone (relay) | status Committed; 99 bytes, version 1; rule_id, t0 and horizon_ts equal the commit's; p_bps equals the bytes' and is in 100–9900; threshold_param equals the rule's registered value; call_id = section 3 over (authority, pool, rule_id, t0); commitment = section 5 over (authority, call_id, bytes, salt) |
| `resolve_call(call_id, outcome, resolution_evidence_hash)` | the agent's resolver | status Revealed; chain time ≥ horizon_ts; brier_e8 (section 8) added to brier_sum_e8; `calls_resolved` += 1; `wins` += outcome |
| `mark_unresolvable(call_id, reason_code)` | the agent's resolver | status Revealed; chain time ≥ horizon_ts + 6 h; reason_code 1 GONE, 2 API, 3 INVALID, 4 NO_DATA; `calls_unresolvable` += 1. Excluded from scoring |

Every instruction emits an event. A committed call that is never revealed stays visible as
`Committed`; it cannot be marked unresolvable, so it cannot leave the public count quietly.
Terms-safe mode: the worker writes `evidence_root`, `evidence_count` and
`resolution_evidence_hash` as zeros.
