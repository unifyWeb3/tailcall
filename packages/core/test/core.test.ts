import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  brierE8,
  brierE8Literal,
  canonicalCallBytes,
  canonicalize,
  CALL_BYTES_LEN,
  commitment,
  CommitmentError,
  ConfigError,
  cacheName,
  deriveCallId,
  deriveSalt,
  deriveSubKeys,
  parseLedgerKey,
  publishableEvidenceHash,
  publishEvidenceHashes,
  ALL_GATES_MASK,
  extractValues,
  ExtractError,
  leafHash,
  merkleProof,
  merkleRoot,
  nodeHash,
  PointerError,
  resolvePointer,
  rootFromProof,
  RULES,
  bytesEqual,
  utf8,
  type SealedCall,
} from "../src/index.js";

const SEED = { seed: 20261204 };
const require_sha256_hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });

describe("JCS (RFC 8785)", () => {
  it("sorts keys by UTF-16 code units, not code points", () => {
    // U+1F600 (surrogate pair D83D DE00) sorts before U+FB01 in UTF-16 order.
    expect(canonicalize({ "ﬁ": 1, "\u{1F600}": 2 })).toBe('{"\u{1F600}":2,"ﬁ":1}');
  });
  it("serializes numbers per ECMAScript", () => {
    expect(canonicalize([1e30, 1e-7, 4.5, 0.002, -0, 333333333.3333333, 1e21])).toBe(
      "[1e+30,1e-7,4.5,0.002,0,333333333.3333333,1e+21]",
    );
  });
  it("rejects non-finite numbers and drops undefined members", () => {
    expect(() => canonicalize(Number.NaN)).toThrow();
    expect(() => canonicalize({ a: Infinity })).toThrow();
    expect(canonicalize({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
  it("is invariant to key insertion order (property)", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null))), (d) => {
        const reversed = Object.fromEntries(Object.entries(d).reverse());
        return canonicalize(d) === canonicalize(reversed);
      }),
      SEED,
    );
  });
});

describe("JSON pointer (RFC 6901)", () => {
  const doc = { foo: ["bar", "baz"], "": 0, "a/b": 1, "m~n": 8, data: { attributes: { x: "1.5" } } };
  it("resolves escapes and arrays", () => {
    expect(resolvePointer(doc, "/foo/0")).toBe("bar");
    expect(resolvePointer(doc, "/")).toBe(0);
    expect(resolvePointer(doc, "/a~1b")).toBe(1);
    expect(resolvePointer(doc, "/m~0n")).toBe(8);
    expect(resolvePointer(doc, "/data/attributes/x")).toBe("1.5");
  });
  it("throws on missing paths instead of returning undefined", () => {
    expect(() => resolvePointer(doc, "/data/attributes/y")).toThrow(PointerError);
    expect(() => resolvePointer(doc, "/foo/2")).toThrow(PointerError);
    expect(() => resolvePointer(doc, "/foo/01")).toThrow(PointerError);
    expect(() => resolvePointer(doc, "foo")).toThrow(PointerError);
  });
  it("extracts scalars only and stringifies numbers", () => {
    expect(extractValues({ a: { n: 0.1, s: "x", z: null } }, ["/a/n", "/a/s", "/a/z"])).toEqual({ "/a/n": "0.1", "/a/s": "x", "/a/z": null });
    expect(() => extractValues({ a: { b: 1 } }, ["/a"])).toThrow(ExtractError);
  });
});

describe("Merkle tree", () => {
  const leavesArb = fc.array(fc.uint8Array({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 40 }).map((xs) => xs.map(leafHash));
  it("every proof verifies against the root (property)", () => {
    fc.assert(
      fc.property(leavesArb, fc.nat(), (leaves, k) => {
        const i = k % leaves.length;
        return bytesEqual(rootFromProof(leaves[i]!, merkleProof(leaves, i)), merkleRoot(leaves));
      }),
      SEED,
    );
  });
  it("changing any leaf changes the root (property)", () => {
    fc.assert(
      fc.property(leavesArb, fc.nat(), (leaves, k) => {
        const i = k % leaves.length;
        const tampered = [...leaves];
        tampered[i] = leafHash(utf8("tampered"));
        return bytesEqual(tampered[i]!, leaves[i]!) || !bytesEqual(merkleRoot(tampered), merkleRoot(leaves));
      }),
      SEED,
    );
  });
  it("does not duplicate the odd leaf (no CVE-2012-2459 collision)", () => {
    const l = ["a", "b", "c"].map((s) => leafHash(utf8(s)));
    expect(bytesEqual(merkleRoot(l), merkleRoot([...l, l[2]!]))).toBe(false);
  });
  it("separates leaf and node domains", () => {
    const a = leafHash(utf8("a"));
    const b = leafHash(utf8("b"));
    const concat = new Uint8Array([...a, ...b]);
    expect(bytesEqual(nodeHash(a, b), leafHash(concat))).toBe(false);
  });
  it("refuses an empty set", () => expect(() => merkleRoot([])).toThrow());
});

describe("commitment", () => {
  const base = (pool: Uint8Array): SealedCall => ({
    ruleId: RULES.NO_CRASH_1H,
    pool,
    t0: 1796396400n,
    horizonTs: 1796400000n,
    pBps: 6500,
    thresholdParam: 5000,
    modelIdHash: new Uint8Array(32).fill(7),
    gateBits: ALL_GATES_MASK,
    claimIds: [2, 3],
  });
  it("is 99 canonical bytes", () => {
    expect(CALL_BYTES_LEN).toBe(99);
    expect(canonicalCallBytes(base(new Uint8Array(32))).length).toBe(99);
  });
  it("copy attack: a different agent can never reproduce another agent's commitment (property)", () => {
    fc.assert(
      fc.property(bytes32, bytes32, bytes32, bytes32, (agentA, agentB, pool, salt) => {
        fc.pre(!bytesEqual(agentA, agentB));
        const call = base(pool);
        const id = deriveCallId(agentA, pool, call.ruleId, call.t0);
        return !bytesEqual(commitment(agentA, id, call, salt), commitment(agentB, id, call, salt));
      }),
      SEED,
    );
  });
  it("wrong salt, changed probability or changed call_id breaks the commitment", () => {
    const agent = new Uint8Array(32).fill(1);
    const call = base(new Uint8Array(32).fill(9));
    const salt = new Uint8Array(32).fill(4);
    const c = commitment(agent, 1n, call, salt);
    expect(bytesEqual(c, commitment(agent, 1n, call, new Uint8Array(32).fill(5)))).toBe(false);
    expect(bytesEqual(c, commitment(agent, 1n, { ...call, pBps: 6501 }, salt))).toBe(false);
    expect(bytesEqual(c, commitment(agent, 2n, call, salt))).toBe(false);
  });
  it("call_id is deterministic and depends on every input", () => {
    const a = new Uint8Array(32).fill(1);
    const p = new Uint8Array(32).fill(2);
    expect(deriveCallId(a, p, RULES.LP_HOLD_1H, 10n)).toBe(deriveCallId(a, p, RULES.LP_HOLD_1H, 10n));
    expect(deriveCallId(a, p, RULES.LP_HOLD_1H, 10n)).not.toBe(deriveCallId(a, p, RULES.LP_HOLD_1H, 11n));
    expect(deriveCallId(a, p, RULES.LP_HOLD_1H, 10n)).not.toBe(deriveCallId(a, p, RULES.NO_CRASH_1H, 10n));
  });
  it("rejects anything outside the pre-registered rule", () => {
    const z = new Uint8Array(32);
    const bad: Partial<SealedCall>[] = [
      { pBps: 99 },
      { pBps: 9901 },
      { pBps: 50.5 },
      { thresholdParam: 4999 }, // NO_CRASH_1H is registered at 5000 bps
      { t0: 1796396401n, horizonTs: 1796400001n }, // not minute-aligned
      { horizonTs: 1796400060n }, // horizon is not t0 + 3600
      { claimIds: [3, 2] },
      { claimIds: [2, 2] },
      { claimIds: [0] },
      { claimIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
      { gateBits: 0x1_0000 },
      { modelIdHash: new Uint8Array(31) },
      { pool: new Uint8Array(31) },
    ];
    for (const b of bad) expect(() => canonicalCallBytes({ ...base(z), ...b })).toThrow(CommitmentError);
    expect(() => canonicalCallBytes({ ...base(z), ruleId: 3 as never })).toThrow(CommitmentError);
  });
});

describe("LEDGER_KEY sub-keys", () => {
  const key = new Uint8Array(32).fill(5);
  it("derives three distinct sub-keys, none equal to the master", () => {
    const s = deriveSubKeys(key);
    const all = [key, s.salt, s.encryption, s.cacheName];
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(bytesEqual(all[i]!, all[j]!)).toBe(false);
  });
  it("salt is deterministic per call_id and differs across call_ids and keys", () => {
    const s = deriveSubKeys(key);
    expect(bytesEqual(deriveSalt(s.salt, 7n), deriveSalt(s.salt, 7n))).toBe(true);
    expect(bytesEqual(deriveSalt(s.salt, 7n), deriveSalt(s.salt, 8n))).toBe(false);
    expect(bytesEqual(deriveSalt(s.salt, 7n), deriveSalt(deriveSubKeys(new Uint8Array(32).fill(6)).salt, 7n))).toBe(false);
  });
  it("cache name is keyed: it is not the plain sha256 of the body", () => {
    const body = utf8('{"data":[]}');
    const name = cacheName(deriveSubKeys(key).cacheName, body);
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(name).not.toBe(Buffer.from(leafHash(body)).toString("hex"));
    expect(name).not.toBe(require_sha256_hex(body));
  });
  it("parses LEDGER_KEY strictly without echoing it", () => {
    expect(parseLedgerKey("ab".repeat(32)).length).toBe(32);
    for (const bad of [undefined, "", "ab".repeat(31), "zz".repeat(32), "ab".repeat(33)]) {
      try {
        parseLedgerKey(bad);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
        if (bad) expect(String(e)).not.toContain(bad);
      }
    }
  });
});

describe("PUBLISH_EVIDENCE_HASHES (terms-safe default)", () => {
  it("defaults to false and accepts only exact true/false", () => {
    expect(publishEvidenceHashes({})).toBe(false);
    expect(publishEvidenceHashes({ PUBLISH_EVIDENCE_HASHES: "" })).toBe(false);
    expect(publishEvidenceHashes({ PUBLISH_EVIDENCE_HASHES: "false" })).toBe(false);
    expect(publishEvidenceHashes({ PUBLISH_EVIDENCE_HASHES: "true" })).toBe(true);
    for (const v of ["1", "yes", "TRUE", "True", " true"]) expect(() => publishEvidenceHashes({ PUBLISH_EVIDENCE_HASHES: v })).toThrow(ConfigError);
  });
  it("writes zeros unless publishing is enabled", () => {
    const h = new Uint8Array(32).fill(0xab);
    expect(publishableEvidenceHash(h, false)).toEqual(new Uint8Array(32));
    expect(publishableEvidenceHash(h, true)).toEqual(h);
  });
});

describe("Brier fixed point", () => {
  it("equals the prompt's literal formula for every p and outcome", () => {
    for (let p = 100; p <= 9900; p++) {
      expect(brierE8(p, true)).toBe(brierE8Literal(p, true));
      expect(brierE8(p, false)).toBe(brierE8Literal(p, false));
    }
  });
  it("matches the float definition (p - o)^2 within 1e-12", () => {
    for (const p of [100, 2500, 5000, 8200, 9900]) {
      for (const o of [true, false]) {
        const f = (p / 10_000 - (o ? 1 : 0)) ** 2;
        expect(Math.abs(Number(brierE8(p, o)) / 1e8 - f)).toBeLessThan(1e-12);
      }
    }
  });
  it("rejects p outside [100, 9900] and non-integers", () => {
    expect(() => brierE8(99, true)).toThrow(RangeError);
    expect(() => brierE8(9901, false)).toThrow(RangeError);
    expect(() => brierE8(50.5, false)).toThrow(RangeError);
  });
});
