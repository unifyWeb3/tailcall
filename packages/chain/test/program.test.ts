import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddressDecoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { fromHex, RULE_SPECS, sha256, toHex, UNRESOLVABLE_REASON_CODES, utf8 } from "@tailcall/core";
import { commitCallIx, decodeAgent, decodeCall, PROGRAM_ERRORS, PROGRAM_ID, programDataAddressOf, programErrorCode, programErrorOf, revealCallIx, seal, upgradeAuthorityOf } from "../src/index.js";

const LIB = readFileSync(join(import.meta.dirname, "../../../programs/tailcall/src/lib.rs"), "utf8");
const addr = (byte: number) => getAddressDecoder().decode(new Uint8Array(32).fill(byte));

describe("client and program agree (programs/tailcall/src/lib.rs)", () => {
  it("program id, error order, rule registry and reason codes match the Rust source", () => {
    expect(LIB).toContain(`declare_id!("${PROGRAM_ID}")`);
    const errEnum = /pub enum TailcallError \{([\s\S]*?)\n\}/.exec(LIB)?.[1] ?? "";
    expect([...errEnum.matchAll(/^\s{4}([A-Z]\w+),$/gm)].map((m) => m[1])).toEqual([...PROGRAM_ERRORS]);
    expect(programErrorCode("CommitAfterT0")).toBe(6003);
    // Append-only registry: the program holds exactly the rules of @tailcall/core, with the same horizon and threshold.
    const rules = [...LIB.matchAll(/RuleSpec \{ id: (\d+), horizon_secs: (\d+), threshold_param: ([\d_]+) \}/g)].map((m) => [Number(m[1]), Number(m[2]), Number((m[3] ?? "").replaceAll("_", ""))]);
    expect(rules).toEqual(Object.entries(RULE_SPECS).map(([id, s]) => [Number(id), s.horizonSecs, s.thresholdParam]));
    for (const [code, n] of Object.entries(UNRESOLVABLE_REASON_CODES)) expect(LIB).toContain(`pub const REASON_${code}: u8 = ${n};`);
  });

  it("seal() reproduces the docs/HASHING.md vector (agent 0x01, pool 0x02)", () => {
    const s = seal(addr(1), { ruleId: 1, pool: new Uint8Array(32).fill(2), t0: 1_796_396_400n, horizonTs: 1_796_400_000n, pBps: 8200, thresholdParam: 500_000, modelIdHash: sha256(utf8("synthetic-model/v1")), gateBits: 1023, claimIds: [1, 25, 41] }, fromHex("b322bd931b4903172c6d953636680155fc2c14331d0f22aefd4382d958ec6eac"));
    expect(s.callId).toBe(11_814_523_718_063_777_106n);
    expect(toHex(s.salt)).toBe("93fae9d574360e7a174d42e986bfde12df1d87bd85bc42898799941f11b22f85");
    expect(toHex(s.commitment)).toBe("8311973e0e481dc68e66b860e8707e45ddc2889e208563363ddd55bc366a4d6d");
  });

  it("instruction data: Anchor discriminator then Borsh arguments", () => {
    const signer = { address: addr(3), signTransactions: async () => [] } as never;
    const c = commitCallIx(signer, addr(4), addr(5), { callId: 258n, commitment: new Uint8Array(32).fill(7), evidenceRoot: new Uint8Array(32), evidenceCount: 0, ruleId: 2, horizonTs: 1_796_400_000n });
    const d = c.data as Uint8Array;
    expect(toHex(d.slice(0, 8))).toBe(toHex(sha256(utf8("global:commit_call")).slice(0, 8)));
    expect(d.length).toBe(8 + 8 + 32 + 32 + 2 + 1 + 8);
    expect([...d.slice(8, 10)]).toEqual([2, 1]); // 258 LE
    expect(d[8 + 8 + 64 + 2]).toBe(2); // rule_id
    const r = revealCallIx(signer, addr(4), addr(5), 1n, new Uint8Array(99), new Uint8Array(32), 5000).data as Uint8Array;
    expect(r.length).toBe(8 + 8 + 4 + 99 + 32 + 2);
    expect([...r.slice(16, 20)]).toEqual([99, 0, 0, 0]); // Vec<u8> length prefix
  });

  it("decodes Agent and Call accounts", () => {
    const le = (n: bigint, size: number) => { const b = new Uint8Array(size); let x = n; for (let i = 0; i < size; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
    const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]));
    const disc = (n: string) => sha256(utf8(`account:${n}`)).slice(0, 8);
    const agent = cat(disc("Agent"), new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), le(4n, 4), utf8("demo"), le(3n, 8), le(2n, 8), le(1n, 8), le(0n, 8), le(3_240_000n, 16), le(1n, 8), le(99n, 8), new Uint8Array([254]));
    expect(decodeAgent(agent)).toMatchObject({ name: "demo", callsCommitted: 3n, callsRevealed: 2n, callsResolved: 1n, brierSumE8: 3_240_000n, wins: 1n, lastCommitSlot: 99n });
    const call = cat(disc("Call"), new Uint8Array(32).fill(1), le(5n, 8), new Uint8Array(32).fill(9), new Uint8Array(32), le(0n, 2), new Uint8Array([1]), le(100n, 8), le(3700n, 8), le(50n, 8), le(7n, 8), new Uint8Array([2]), le(8200n, 2), new Uint8Array([1, 1]), new Uint8Array(32), new Uint8Array([0]), le(60n, 8), le(3800n, 8), new Uint8Array([255]));
    expect(decodeCall(call)).toMatchObject({ callId: 5n, ruleId: 1, t0: 100n, horizonTs: 3700n, status: "Resolved", pBps: 8200, outcome: true, finalTs: 3800n });
    expect(() => decodeCall(agent)).toThrow("not a Call account");
    expect(programErrorOf("Program log: AnchorError ... custom program error: 0x1773")).toBe("CommitAfterT0");
  });
});

describe("upgrade authority (pnpm verify, D77)", () => {
  const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  const u64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
  const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]));
  it("decodes the programdata address, a set authority and a revoked one", () => {
    expect(programDataAddressOf(cat(u32(2), new Uint8Array(32).fill(4)))).toBe(addr(4));
    expect(upgradeAuthorityOf(cat(u32(3), u64(530_212_515n), new Uint8Array([1]), new Uint8Array(32).fill(6), new Uint8Array(10)))).toEqual({ slot: 530_212_515n, authority: addr(6) });
    expect(upgradeAuthorityOf(cat(u32(3), u64(7n), new Uint8Array([0]), new Uint8Array(32)))).toEqual({ slot: 7n, authority: null });
    expect(() => programDataAddressOf(cat(u32(3), new Uint8Array(32)))).toThrow("not an upgradeable-loader Program account");
    expect(() => upgradeAuthorityOf(cat(u32(3), u64(1n), new Uint8Array([2])))).toThrow("malformed");
  });
});
