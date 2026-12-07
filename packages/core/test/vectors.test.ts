// Recomputes every vector in docs/HASHING.md with the production code.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  brierE8,
  claimIdsOf,
  parseCallBytes,
  cacheName,
  canonicalCallBytes,
  canonicalize,
  deriveSalt,
  deriveSubKeys,
  sha256,
  commitment,
  deriveCallId,
  fromHex,
  leafHash,
  merkleProof,
  merkleRoot,
  recordLeaf,
  rootFromProof,
  toHex,
  utf8,
  type EvidenceRecord,
  type RuleId,
} from "../src/index.js";

const doc = readFileSync(fileURLToPath(new URL("../../../docs/HASHING.md", import.meta.url)), "utf8");
const m = /<!-- vectors:begin -->\s*```json\n([\s\S]*?)\n```\s*<!-- vectors:end -->/.exec(doc);
if (!m?.[1]) throw new Error("vectors block missing from docs/HASHING.md");
interface Vectors {
  jcs: { input: unknown; canonical: string };
  record: { input: EvidenceRecord; leaf: string };
  merkle: Record<string, string | string[] | { side: "left" | "right"; hash: string }[]>;
  keys: Record<string, string>;
  call: Record<string, string | number | number[] | string[]>;
  brier_e8: { p_bps: number; outcome: boolean; brier_e8: string }[];
}
const V = JSON.parse(m[1]) as Vectors;

describe("docs/HASHING.md vectors", () => {
  it("JCS", () => expect(canonicalize(V.jcs.input)).toBe(V.jcs.canonical));

  it("evidence record leaf", () => expect(toHex(recordLeaf(V.record.input))).toBe(V.record.leaf));

  it("merkle roots and proof", () => {
    const leaves = (V.merkle["leaf_inputs_utf8"] as string[]).map((s) => leafHash(utf8(s)));
    for (const n of [1, 2, 3, 5]) expect(toHex(merkleRoot(leaves.slice(0, n)))).toBe(V.merkle[`root_${n}`]);
    const proof = merkleProof(leaves, 4);
    expect(proof.map((s) => ({ side: s.side, hash: toHex(s.hash) }))).toEqual(V.merkle["proof_5_index_4"]);
    expect(toHex(rootFromProof(leaves[4]!, proof))).toBe(V.merkle["root_5"]);
  });

  it("LEDGER_KEY sub-keys and cache name", () => {
    const sub = deriveSubKeys(fromHex(V.keys["ledger_key_hex"]!));
    expect(toHex(sub.salt)).toBe(V.keys["salt_key_hex"]);
    expect(toHex(sub.encryption)).toBe(V.keys["encryption_key_hex"]);
    expect(toHex(sub.cacheName)).toBe(V.keys["cache_name_key_hex"]);
    expect(cacheName(sub.cacheName, utf8("hello"))).toBe(V.keys["cache_name_of_utf8_hello"]);
  });

  it("call_id, salt, call bytes and commitment", () => {
    const c = V.call;
    const agent = fromHex(c["agent_hex"] as string);
    const pool = fromHex(c["pool_hex"] as string);
    const ruleId = c["rule_id"] as RuleId;
    const callId = deriveCallId(agent, pool, ruleId, BigInt(c["window_start"] as string));
    expect(callId.toString()).toBe(c["call_id"]);
    const salt = deriveSalt(deriveSubKeys(fromHex(V.keys["ledger_key_hex"]!)).salt, callId);
    expect(toHex(salt)).toBe(c["salt_hex"]);
    const call = {
      ruleId,
      pool,
      t0: BigInt(c["t0"] as string),
      horizonTs: BigInt(c["horizon_ts"] as string),
      pBps: c["p_bps"] as number,
      thresholdParam: c["threshold_param"] as number,
      modelIdHash: sha256(utf8(c["model_id_utf8"] as string)),
      gateBits: c["gate_bits"] as number,
      claimIds: c["claim_ids"] as number[],
    };
    expect(toHex(canonicalCallBytes(call))).toBe(c["canonical_call_bytes_hex"]);
    expect(toHex(commitment(agent, callId, call, salt))).toBe(c["commitment_hex"]);
    // D80: the vector's claim ids are the registry's ids of its named features.
    expect(claimIdsOf(c["claim_features"] as string[])).toEqual(c["claim_ids"]);
    // parseCallBytes is the strict inverse: the vector's bytes parse back to the same call.
    const parsed = parseCallBytes(fromHex(c["canonical_call_bytes_hex"] as string));
    expect({ ...parsed, pool: toHex(parsed.pool), modelIdHash: toHex(parsed.modelIdHash) }).toEqual({ ...call, pool: toHex(call.pool), modelIdHash: toHex(call.modelIdHash) });
    const padded = fromHex(c["canonical_call_bytes_hex"] as string);
    padded[98] = 7;
    expect(() => parseCallBytes(padded)).toThrow("not canonical");
  });

  it("brier fixed point", () => {
    for (const b of V.brier_e8) expect(brierE8(b.p_bps, b.outcome).toString()).toBe(b.brier_e8);
  });
});
