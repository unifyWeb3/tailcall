// Prints the test vectors embedded in docs/HASHING.md. packages/core/test/vectors.test.ts
// parses that block from the doc and recomputes every value, so doc and code cannot drift.
// Run: pnpm exec tsx scripts/hash-vectors.ts
import {
  claimIdsOf,
  brierE8,
  canonicalize,
  commitment,
  deriveCallId,
  leafHash,
  merkleProof,
  merkleRoot,
  recordLeaf,
  RULES,
  canonicalCallBytes,
  cacheName,
  deriveSalt,
  deriveSubKeys,
  ALL_GATES_MASK,
  sha256,
  toHex,
  utf8,
  type EvidenceRecord,
  type SealedCall,
} from "../packages/core/src/index.js";

const fill = (b: number): Uint8Array => new Uint8Array(32).fill(b);

const jcsInput = { b: 2, a: [1, "x", null, true], "é": "0.5", "1": -0, z: { y: 1e30, x: 1e-7 } };

const record: EvidenceRecord = {
  v: 1,
  evidence_id: "ev_0000000000000001",
  provider: "key",
  endpoint: "/onchain/networks/{network}/pools/{address}",
  params: { network: "solana", address: "SyntheticPool1111111111111111111111111111111", include_composition: "true" },
  status: 200,
  fetched_at: "2026-12-06T12:00:00.000Z",
  values: { "/data/attributes/quote_token_balance": "1087.19", "/data/attributes/base_token_price_usd": "0.00256" },
};

const leaves = ["a", "b", "c", "d", "e"].map((s) => leafHash(utf8(s)));

const ledgerKey = new Uint8Array(32).fill(5);
const sub = deriveSubKeys(ledgerKey);
const modelIdHash = sha256(utf8("synthetic-model/v1"));

// D80: the claim ids come from the registry, for three named features.
const claimFeatures = ["reserve_usd", "mint_authority", "lp_1h_removed_usd"];
const call: SealedCall = {
  ruleId: RULES.LP_HOLD_1H,
  pool: fill(2),
  t0: 1796396400n,
  horizonTs: 1796400000n,
  pBps: 8200,
  thresholdParam: 500_000,
  modelIdHash,
  gateBits: ALL_GATES_MASK,
  claimIds: claimIdsOf(claimFeatures),
};
const callId = deriveCallId(fill(1), fill(2), RULES.LP_HOLD_1H, 1796396400n);
const salt = deriveSalt(sub.salt, callId);

const vectors = {
  jcs: { input: jcsInput, canonical: canonicalize(jcsInput) },
  record: { input: record, leaf: toHex(recordLeaf(record)) },
  merkle: {
    leaf_inputs_utf8: ["a", "b", "c", "d", "e"],
    root_1: toHex(merkleRoot(leaves.slice(0, 1))),
    root_2: toHex(merkleRoot(leaves.slice(0, 2))),
    root_3: toHex(merkleRoot(leaves.slice(0, 3))),
    root_5: toHex(merkleRoot(leaves)),
    proof_5_index_4: merkleProof(leaves, 4).map((s) => ({ side: s.side, hash: toHex(s.hash) })),
  },
  keys: {
    ledger_key_hex: toHex(ledgerKey),
    salt_key_hex: toHex(sub.salt),
    encryption_key_hex: toHex(sub.encryption),
    cache_name_key_hex: toHex(sub.cacheName),
    cache_name_of_utf8_hello: cacheName(sub.cacheName, utf8("hello")),
  },
  call: {
    agent_hex: toHex(fill(1)),
    pool_hex: toHex(fill(2)),
    window_start: "1796396400",
    call_id: callId.toString(),
    t0: "1796396400",
    horizon_ts: "1796400000",
    rule_id: RULES.LP_HOLD_1H,
    p_bps: 8200,
    threshold_param: 500000,
    model_id_utf8: "synthetic-model/v1",
    gate_bits: ALL_GATES_MASK,
    claim_features: claimFeatures,
    claim_ids: claimIdsOf(claimFeatures),
    salt_hex: toHex(salt),
    canonical_call_bytes_hex: toHex(canonicalCallBytes(call)),
    commitment_hex: toHex(commitment(fill(1), callId, call, salt)),
  },
  brier_e8: [
    { p_bps: 8200, outcome: true, brier_e8: brierE8(8200, true).toString() },
    { p_bps: 8200, outcome: false, brier_e8: brierE8(8200, false).toString() },
    { p_bps: 100, outcome: true, brier_e8: brierE8(100, true).toString() },
    { p_bps: 5000, outcome: false, brier_e8: brierE8(5000, false).toString() },
  ],
};

process.stdout.write(`${JSON.stringify(vectors, null, 2)}\n`);
