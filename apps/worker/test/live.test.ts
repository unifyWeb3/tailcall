// Live engine against an in-memory chain that applies the program's rules (D78). Each failpoint is
// simulated by throwing from the engine at that point, then a fresh engine is built on the same
// store and chain, as after a SIGKILL. The real-process version of this runs in scripts/chaos.sh.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import pino from "pino";
import { generateKeyPairSigner, getAddressDecoder, getAddressEncoder, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import { PROGRAM_ID, SendRefusedError, type ChainPort, type SignedTx, type TxStatus } from "@tailcall/chain";
import { deriveSubKeys, sha256, toHex, utf8 } from "@tailcall/core";
import type { Clock } from "@tailcall/data";
import { InvariantError, LiveEngine, syntheticPool, type ResolveAttempt } from "../src/live/engine.js";
import { failpointFrom, FAILPOINTS, type Failpoint } from "../src/live/failpoint.js";
import { checkRecords, readAgentState, readLedgerRecords, resultsFor } from "@tailcall/chain";
import { checkCluster, DEMO_AGENT, DEVNET_GENESIS, isLocalRpc, loadSigner, PRODUCTION_AGENT, rehearsalRefusal, runLive } from "../src/live/run.js";
import { LiveStore, type LiveRecord } from "../src/live/store.js";

const disc = (p: string, n: string): string => toHex(sha256(utf8(`${p}:${n}`)).slice(0, 8));
const IX = { init: disc("global", "init_agent"), commit: disc("global", "commit_call"), reveal: disc("global", "reveal_call"), resolve: disc("global", "resolve_call"), mark: disc("global", "mark_unresolvable") };
const enc = getAddressEncoder();
const dec = getAddressDecoder();

interface FakeCall { agent: Address; callId: bigint; commitment: Uint8Array; ruleId: number; t0: bigint; horizonTs: bigint; committedTs: bigint; status: 0 | 1 | 2 | 3; pBps: number; outcome: boolean | null; reason: number; revealedTs: bigint; finalTs: bigint }

class Bytes {
  parts: number[] = [];
  raw(b: Uint8Array): this { this.parts.push(...b); return this; }
  n(v: bigint, size: number): this { for (let i = 0; i < size; i++) this.parts.push(Number((BigInt.asUintN(size * 8, v) >> BigInt(8 * i)) & 0xffn)); return this; }
  done(): Uint8Array { return Uint8Array.from(this.parts); }
}

/** The program's rules for the instructions the engine sends; no signature checks. */
class FakeChain implements ChainPort {
  time = 1_800_000_000n;
  height = 1000n;
  accounts = new Map<string, Uint8Array>();
  calls = new Map<string, FakeCall>();
  txs = new Map<string, TxStatus>();
  events: string[] = [];
  private seq = 0;
  dropSends = false;
  agents = new Map<string, { authority: Address; resolver: Address; committed: number }>();

  async genesisHash(): Promise<string> { return "fake"; }
  async chainTime(): Promise<bigint> { return this.time; }
  async blockHeight(): Promise<bigint> { return this.height; }
  async account(a: Address): Promise<Uint8Array | null> {
    const c = this.calls.get(a);
    return c ? this.encodeCall(c) : (this.accounts.get(a) ?? null);
  }
  async sign(_payer: TransactionSigner, ix: Instruction): Promise<SignedTx> {
    const sig = `sig${++this.seq}`;
    const wire = Buffer.from(JSON.stringify({ sig, data: toHex(ix.data as Uint8Array), accounts: (ix.accounts ?? []).map((m) => m.address) })).toString("base64");
    return { sig, wire, lastValidBlockHeight: this.height + 150n };
  }
  async send(wire: string): Promise<void> {
    const tx = JSON.parse(Buffer.from(wire, "base64").toString()) as { sig: string; data: string; accounts: Address[] };
    if (this.txs.has(tx.sig)) return; // already processed
    if (this.dropSends) return; // lost on the way: never lands
    const err = this.preflight(tx.data, tx.accounts);
    if (err) throw new SendRefusedError("preflight", err === "in_use" ? undefined : (err as never), err === "in_use");
    this.apply(tx.data, tx.accounts);
    this.txs.set(tx.sig, { state: "confirmed" });
  }
  async status(sig: string): Promise<TxStatus> { return this.txs.get(sig) ?? { state: "none" }; }
  async agentCallAccounts(agent: Address): Promise<Uint8Array[]> { return [...this.calls.values()].filter((c) => c.agent === agent).map((c) => this.encodeCall(c)); }

  private preflight(hex: string, acc: Address[]): string | null {
    const d = Buffer.from(hex, "hex");
    const kind = hex.slice(0, 16);
    const call = this.calls.get(acc[2] ?? "");
    if (kind === IX.commit) {
      if (call) return "in_use";
      const horizon = d.readBigInt64LE(8 + 8 + 32 + 32 + 2 + 1);
      if (this.time > horizon - 3600n) return "CommitAfterT0";
    } else if (kind === IX.reveal) {
      if (!call || call.status !== 0) return "NotCommitted";
    } else if (kind === IX.resolve) {
      if (!call || call.status !== 1) return "NotRevealed";
      if (this.time < call.horizonTs) return "BeforeHorizon";
    } else if (kind === IX.mark) {
      if (!call || call.status !== 1) return "NotRevealed";
      if (this.time < call.horizonTs + 6n * 3600n) return "BeforeGrace";
    }
    return null;
  }

  private apply(hex: string, acc: Address[]): void {
    const d = Buffer.from(hex, "hex");
    const kind = hex.slice(0, 16);
    if (kind === IX.init) {
      const meta = { authority: acc[0] as Address, resolver: dec.decode(d.subarray(d.length - 32)), committed: 0 };
      this.agents.set(acc[1] as string, meta);
      this.accounts.set(acc[1] as string, this.encodeAgent(meta.authority, meta.resolver, 0));
      return;
    }
    const callAddr = acc[2] as string;
    if (kind === IX.commit) {
      const horizonTs = d.readBigInt64LE(8 + 8 + 32 + 32 + 2 + 1);
      this.calls.set(callAddr, { agent: acc[1] as Address, callId: d.readBigUInt64LE(8), commitment: Uint8Array.from(d.subarray(16, 48)), ruleId: d[8 + 8 + 32 + 32 + 2] as number, t0: horizonTs - 3600n, horizonTs, committedTs: this.time, status: 0, pBps: 0, outcome: null, reason: 0, revealedTs: 0n, finalTs: 0n });
      const meta = this.agents.get(acc[1] as string);
      if (meta) { meta.committed++; this.accounts.set(acc[1] as string, this.encodeAgent(meta.authority, meta.resolver, meta.committed)); }
      this.events.push(`commit:${callAddr}`);
      return;
    }
    const c = this.calls.get(callAddr) as FakeCall;
    if (kind === IX.reveal) { const len = d.readUInt32LE(16); c.status = 1; c.revealedTs = this.time; c.pBps = d.readUInt16LE(20 + len + 32); this.events.push(`reveal:${callAddr}`); }
    if (kind === IX.resolve) { c.status = 2; c.finalTs = this.time; c.outcome = d[16] === 1; this.events.push(`resolve:${callAddr}`); }
    if (kind === IX.mark) { c.status = 3; c.finalTs = this.time; c.reason = d[16] as number; this.events.push(`unresolvable:${callAddr}`); }
  }

  encodeCall(c: FakeCall): Uint8Array {
    const b = new Bytes().raw(Buffer.from(disc("account", "Call"), "hex")).raw(new Uint8Array(enc.encode(c.agent))).n(c.callId, 8).raw(c.commitment).raw(new Uint8Array(32)).n(0n, 2).n(BigInt(c.ruleId), 1)
      .n(c.t0, 8).n(c.horizonTs, 8).n(c.committedTs, 8).n(7n, 8).n(BigInt(c.status), 1).n(BigInt(c.pBps), 2);
    if (c.outcome === null) b.n(0n, 1); else b.n(1n, 1).n(c.outcome ? 1n : 0n, 1);
    return b.raw(new Uint8Array(32)).n(BigInt(c.reason), 1).n(c.revealedTs, 8).n(c.finalTs, 8).done();
  }

  encodeAgent(authority: Address, resolver: Address, committed: number): Uint8Array {
    const name = utf8("t");
    return new Bytes().raw(Buffer.from(disc("account", "Agent"), "hex")).raw(new Uint8Array(enc.encode(authority))).raw(new Uint8Array(enc.encode(resolver))).n(BigInt(name.length), 4).raw(name).n(BigInt(committed), 8).n(0n, 8 * 3 + 16 + 8 + 8).done();
  }
}

class Crash extends Error {}
const subKeys = deriveSubKeys(sha256(utf8("test ledger key")));
const log = pino({ level: "silent" });

interface Rig { chain: FakeChain; store: LiveStore; agent: KeyPairSigner; resolver: KeyPairSigner; dir: string; resolveWith: ResolveAttempt }

async function rig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "tailcall-live-"));
  return { chain: new FakeChain(), store: new LiveStore(join(dir, "live"), subKeys), agent: await generateKeyPairSigner(), resolver: await generateKeyPairSigner(), dir, resolveWith: { kind: "resolved", outcome: true } };
}

async function engine(r: Rig, crashAt?: Failpoint, crashOnHit = 1): Promise<LiveEngine> {
  let hits = 0;
  // Each poll lets one block pass, so a transaction that never lands expires.
  const clock: Clock = { nowMs: () => Number(r.chain.time) * 1000, sleep: async () => { r.chain.height += 1n; } };
  const e = await LiveEngine.create({
    chain: r.chain, store: r.store, agent: r.agent, resolver: r.resolver, saltKey: subKeys.salt, clock, log,
    failpoint: (f) => { if (f === crashAt && ++hits === crashOnHit) throw new Crash(f); },
    resolve: async () => r.resolveWith,
    ledgerDir: join(r.dir, "ledger", "calls"),
  });
  await e.ensureAgent("t");
  return e;
}

const POOL = syntheticPool(sha256(utf8("tailcall/test/pool")));
function admission(r: Rig) {
  const t0 = Number((r.chain.time / 60n + 4n) * 60n);
  return { pool: POOL, dex: null, ruleId: 1, pBps: 6100, t0, horizonTs: t0 + 3600, decidedAtMs: Number(r.chain.time) * 1000, modelIdHash: "cf48f292b9014fdbe9ad0931ecbc7725b6023091e1af52e24aeba3c2803de2aa", gateBits: 3, claimIds: [1, 25, 41], source: "pipeline" as const };
}

/** Runs the whole life of one call; a Crash at any point restarts with a fresh engine. */
async function lifecycle(r: Rig, crashAt?: Failpoint, crashOnHit = 1): Promise<LiveRecord> {
  let e = await engine(r, crashAt, crashOnHit);
  const restart = async (): Promise<void> => { e = await engine(r); await e.reconcile(); };
  const step = async (f: () => Promise<unknown>): Promise<void> => { try { await f(); } catch (x) { if (!(x instanceof Crash)) throw x; await restart(); await e.advance(); } };
  const a = admission(r);
  await step(() => e.admit(a));
  r.chain.time = BigInt(a.horizonTs);
  await step(() => e.advance());
  r.chain.time = BigInt(a.horizonTs + 600);
  await step(() => e.advance());
  if (r.resolveWith.kind !== "resolved") {
    r.chain.time = BigInt(a.horizonTs + 6 * 3600 + 2);
    await step(() => e.advance());
  }
  await restart();
  return r.store.list()[0] as LiveRecord;
}

function assertClean(r: Rig, rec: LiveRecord, final: string): void {
  expect(rec.state).toBe(final);
  expect(r.chain.calls.size).toBe(1);
  const evs = r.chain.events;
  for (const k of ["commit", "reveal"]) expect(evs.filter((x) => x.startsWith(`${k}:`))).toHaveLength(1);
  expect(evs.filter((x) => x.startsWith("resolve:") || x.startsWith("unresolvable:"))).toHaveLength(1);
  expect(rec.outbox.every((x) => x.state === "confirmed")).toBe(true);
  expect(rec.history.every((h, i) => i === 0 || rec.history[i - 1]?.to === h.from)).toBe(true);
}

describe("live engine: outbox, reconciler, failpoints (section 9, D78)", () => {
  it("seals, commits, reveals at the horizon and resolves after the delay, once each", async () => {
    const r = await rig();
    const rec = await lifecycle(r);
    assertClean(r, rec, "RESOLVED");
    expect(rec.history.map((h) => h.to)).toEqual(["VERIFIED", "SEALING", "SENT", "COMMITTED", "REVEAL_DUE", "REVEALED", "RESOLVE_DUE", "RESOLVED"]);
    const chainCall = [...r.chain.calls.values()][0] as FakeCall;
    expect(chainCall.pBps).toBe(6100);
    // D80: the claim template ids are sealed in bytes 90-98 (count, then ids, zero-padded).
    expect(rec.callBytes.slice(180)).toBe("030119290000000000");
    expect(chainCall.outcome).toBe(true);
    const ledger = JSON.parse(readFileSync(join(r.dir, "ledger", "calls", `${rec.callId}.json`), "utf8")) as { status: string; outcome: boolean; salt: string };
    expect(ledger).toMatchObject({ status: "Resolved", outcome: true });
    expect(ledger.salt).toHaveLength(64);
  });

  for (const fp of FAILPOINTS) {
    for (const hit of [1, 2, 3]) {
      if (fp === "after_store" && hit > 1) continue; // after_store fires once per call
      it(`crash at ${fp} (${["commit", "reveal", "resolve"][hit - 1]}) recovers to exactly one call, one event per action`, async () => {
        const r = await rig();
        assertClean(r, await lifecycle(r, fp, hit), "RESOLVED");
      });
    }
  }

  it("verify checks (M5): records match the chain, results.json recomputes, tampering is caught", async () => {
    const r = await rig();
    const rec = await lifecycle(r);
    expect(rec.state).toBe("RESOLVED");
    const root = join(r.dir, "ledger");
    const state = await readAgentState(r.chain, r.agent.address);
    const records = readLedgerRecords(root);
    expect(records).toHaveLength(1);
    expect(checkRecords(state, r.agent.address, records).failures).toEqual([]);
    expect(state.callsCommitted).toBe(1);
    const asOf = Number(r.chain.time);
    const a = resultsFor(state, records, null, asOf);
    expect(resultsFor(await readAgentState(r.chain, r.agent.address), readLedgerRecords(root), null, asOf)).toEqual(a);
    const res = JSON.parse(a.json) as { calls: { category: string; p_bps: number; outcome: number }[]; counts: Record<string, number> };
    expect(res.calls).toMatchObject([{ category: "resolved", p_bps: 6100, outcome: 1 }]);
    expect(res.counts).toMatchObject({ calls_committed: 1, call_accounts: 1, ledger_records: 1 });
    // A call seen before it resolved scores nothing yet: as_of before final_ts.
    expect((JSON.parse(resultsFor(state, records, null, rec.horizonTs).json) as { calls: { category: string }[] }).calls[0]?.category).toBe("pending");
    // Tampering: another salt, another p, a missing record.
    const bad = records.map((x) => ({ ...x, salt: "00".repeat(32) }));
    expect(checkRecords(state, r.agent.address, bad).failures.join()).toContain("commitment recomputed");
    const lie = records.map((x) => ({ ...x, p_bps: 9000 }));
    expect(checkRecords(state, r.agent.address, lie).failures.join()).toContain("record p differs");
    expect(checkRecords(state, r.agent.address, []).failures.join()).toContain("missing from the ledger");
  });

  it("B1 for live calibration comes from the agent's resolved calls on chain (D81); 5000 when none", async () => {
    const r = await rig();
    const e0 = await engine(r);
    expect(await e0.b1Table()).toEqual({ 1: 5000, 2: 5000 });
    const rec = await lifecycle(r); // LP_HOLD_1H, resolved YES
    expect(rec.state).toBe("RESOLVED");
    const e = await engine(r);
    expect(await e.b1Table()).toEqual({ 1: 9900, 2: 5000 }); // 1 of 1 YES, clamped to 9900
    // Another agent's resolved call does not count.
    const other = [...r.chain.calls.values()][0] as FakeCall;
    other.agent = (await generateKeyPairSigner()).address;
    expect(await e.b1Table()).toEqual({ 1: 5000, 2: 5000 });
  });

  it("unresolvable: GONE waits for horizon + 6 h on chain, then marks it once", async () => {
    const r = await rig();
    r.resolveWith = { kind: "unresolvable", code: "GONE" };
    const rec = await lifecycle(r, "after_send", 3);
    assertClean(r, rec, "UNRESOLVABLE");
    expect(([...r.chain.calls.values()][0] as FakeCall).reason).toBe(1);
  });

  it("a commit that can no longer land before t0 is rejected, never sealed late (D28)", async () => {
    const r = await rig();
    const e = await engine(r, "after_store");
    const a = admission(r);
    await expect(e.admit(a)).rejects.toBeInstanceOf(Crash);
    r.chain.time = BigInt(a.t0 + 1);
    const e2 = await engine(r);
    await e2.reconcile();
    const rec = r.store.list()[0] as LiveRecord;
    expect(rec.state).toBe("REJECTED");
    expect(r.chain.calls.size).toBe(0);
    await e2.advance();
    expect(r.chain.calls.size).toBe(0);
  });

  it("a signed commit whose blockhash expired is signed again and lands once", async () => {
    const r = await rig();
    const e = await engine(r, "after_send");
    r.chain.dropSends = true;
    await expect(e.admit(admission(r))).rejects.toBeInstanceOf(Crash);
    expect(r.chain.calls.size).toBe(0);
    r.chain.dropSends = false;
    r.chain.height += 151n;
    const e2 = await engine(r);
    await e2.reconcile();
    await e2.advance();
    const rec = r.store.list()[0] as LiveRecord;
    expect(rec.state).toBe("COMMITTED");
    expect(rec.outbox[0]?.attempts).toBe(2);
    expect(r.chain.events.filter((x) => x.startsWith("commit:"))).toHaveLength(1);
  });

  it("a transient RPC failure on the pre-send chain read backs the row off instead of aborting the tick (429, 2026-12-12)", async () => {
    const r = await rig();
    const e = await engine(r);
    const a = admission(r);
    await e.admit(a);
    r.chain.time = BigInt(a.horizonTs);
    const origAccount = r.chain.account.bind(r.chain);
    let failReads = 1;
    r.chain.account = async (addr: Address) => {
      if (failReads-- > 0) throw new Error("HTTP error (429): Too Many Requests");
      return origAccount(addr);
    };
    await e.advance();
    const rec = r.store.list()[0] as LiveRecord;
    expect(rec.state).not.toBe("REVEALED");
    const revealRow = rec.outbox.find((x) => x.action === "reveal");
    expect(revealRow?.state).toBe("pending");
    expect(revealRow?.error).toBe("Error");
    expect(r.chain.events.filter((x) => x.startsWith("reveal:"))).toHaveLength(0);
    r.chain.time += 10n;
    await e.advance();
    expect(r.chain.events.filter((x) => x.startsWith("reveal:"))).toHaveLength(1);
  });

  it("a transient RPC failure while polling a sent transaction is tolerated until it confirms", async () => {
    const r = await rig();
    const e = await engine(r);
    const a = admission(r);
    await e.admit(a);
    r.chain.time = BigInt(a.horizonTs);
    const origStatus = r.chain.status.bind(r.chain);
    let failPolls = 1;
    r.chain.status = async (sig: string) => {
      if (failPolls-- > 0) throw new Error("HTTP error (429): Too Many Requests");
      return origStatus(sig);
    };
    await e.advance();
    expect(r.chain.events.filter((x) => x.startsWith("reveal:"))).toHaveLength(1);
    expect((r.store.list()[0] as LiveRecord).state).toBe("REVEALED");
  });

  it("a transient RPC failure during reconcile skips the record instead of aborting", async () => {
    const r = await rig();
    const e = await engine(r);
    await e.admit(admission(r));
    const origAccount = r.chain.account.bind(r.chain);
    r.chain.account = async () => { throw new Error("HTTP error (429): Too Many Requests"); };
    await e.reconcile();
    r.chain.account = origAccount;
    await e.reconcile();
    expect((r.store.list()[0] as LiveRecord).state).toBe("COMMITTED");
  });

  it("chain ahead of local (a third party relayed the reveal): local follows the chain", async () => {
    const r = await rig();
    const e = await engine(r, "after_confirm");
    const a = admission(r);
    await expect(e.admit(a)).rejects.toBeInstanceOf(Crash);
    const c = [...r.chain.calls.values()][0] as FakeCall;
    c.status = 1;
    c.pBps = 6100;
    const e2 = await engine(r);
    await e2.reconcile();
    expect((r.store.list()[0] as LiveRecord).state).toBe("REVEALED");
  });

  it("a different commitment at our PDA is an invariant breach, not a silent overwrite", async () => {
    const r = await rig();
    const e = await engine(r, "after_confirm");
    await expect(e.admit(admission(r))).rejects.toBeInstanceOf(Crash);
    const c = [...r.chain.calls.values()][0] as FakeCall;
    c.commitment = new Uint8Array(32).fill(9);
    const e2 = await engine(r);
    await expect(e2.reconcile()).rejects.toBeInstanceOf(InvariantError);
  });

  it("the store is encrypted: no call bytes or p on disk, and another key cannot read it", async () => {
    const r = await rig();
    const e = await engine(r);
    const rec = (await e.admit(admission(r))) as LiveRecord;
    const files = readdirSync(join(r.dir, "live"));
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(r.dir, "live", files[0] as string));
    expect(raw.includes(Buffer.from(rec.callBytes))).toBe(false);
    expect(raw.includes(Buffer.from(rec.callId))).toBe(false);
    expect(raw.includes(Buffer.from("6100"))).toBe(false);
    const other = new LiveStore(join(r.dir, "live"), deriveSubKeys(sha256(utf8("another key"))));
    expect(() => other.list()).toThrow("failed authentication");
  });
});

describe("live boot refusals (D77, D78)", () => {
  const u32 = (n: number): number[] => [n & 255, (n >> 8) & 255, 0, 0];
  async function cluster(genesis: string, authority: Address | null): Promise<FakeChain> {
    const c = new FakeChain();
    c.genesisHash = async () => genesis;
    const pd = (await generateKeyPairSigner()).address;
    c.accounts.set(PROGRAM_ID, Uint8Array.from([...u32(2), ...enc.encode(pd)]));
    c.accounts.set(pd, Uint8Array.from([...u32(3), ...new Array(8).fill(0), ...(authority ? [1, ...enc.encode(authority)] : [0])]));
    return c;
  }
  const signal = new AbortController().signal;

  it("refuses an upgradeable program on devnet, accepts it on a local validator, accepts an immutable one on devnet", async () => {
    const auth = (await generateKeyPairSigner()).address;
    await expect(checkCluster(await cluster(DEVNET_GENESIS, auth), "https://api.devnet.solana.com", log, signal)).rejects.toThrow("still upgradeable");
    await expect(checkCluster(await cluster("local-genesis", auth), "http://127.0.0.1:8899", log, signal)).resolves.toBeUndefined();
    await expect(checkCluster(await cluster(DEVNET_GENESIS, null), "https://api.devnet.solana.com", log, signal)).resolves.toBeUndefined();
  });

  it("refuses a non-local cluster that is not devnet (mainnet genesis), and a missing program", async () => {
    await expect(checkCluster(await cluster("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", null), "https://api.mainnet-beta.solana.com", log, signal)).rejects.toThrow("not devnet");
    const empty = new FakeChain();
    empty.genesisHash = async () => DEVNET_GENESIS;
    await expect(checkCluster(empty, "https://api.devnet.solana.com", log, signal)).rejects.toThrow("not deployed");
  });

  it("--rehearsal: only the demo agent key, never the production key, devnet only; an upgradeable program is accepted (D82)", async () => {
    expect(rehearsalRefusal(PRODUCTION_AGENT, "https://api.devnet.solana.com")).toContain("refuses the production agent key");
    expect(rehearsalRefusal((await generateKeyPairSigner()).address, "https://api.devnet.solana.com")).toContain("only with the demo agent key");
    expect(rehearsalRefusal(DEMO_AGENT, "http://127.0.0.1:8899")).toContain("devnet only");
    expect(rehearsalRefusal(DEMO_AGENT, "https://api.devnet.solana.com")).toBeNull();
    const auth = (await generateKeyPairSigner()).address;
    await expect(checkCluster(await cluster(DEVNET_GENESIS, auth), "https://api.devnet.solana.com", log, signal, true)).resolves.toBeUndefined();
    await expect(checkCluster(await cluster("local-genesis", auth), "http://127.0.0.1:8899", log, signal, true)).rejects.toThrow("devnet only");
    await expect(checkCluster(await cluster("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", auth), "https://api.mainnet-beta.solana.com", log, signal, true)).rejects.toThrow("devnet only");
    // Without --rehearsal the same devnet program still blocks the worker.
    await expect(checkCluster(await cluster(DEVNET_GENESIS, auth), "https://api.devnet.solana.com", log, signal)).rejects.toThrow("still upgradeable");
  });

  it("config refusals: no RPC URL, synthetic off local, calibration on, unknown failpoint, bad keys", async () => {
    const base = { root: "/nonexistent", once: true, intEnv: (_n: string, d: number) => d };
    await expect(runLive({ ...base, env: {} })).rejects.toThrow("SOLANA_RPC_URL is required");
    await expect(runLive({ ...base, env: { SOLANA_RPC_URL: "https://api.devnet.solana.com", LIVE_SOURCE: "synthetic" } })).rejects.toThrow("local validator only");
    await expect(runLive({ ...base, env: { SOLANA_RPC_URL: "http://127.0.0.1:8899", CALIBRATION_K: "1.5" } })).rejects.toThrow("CALIBRATION_K");
    await expect(runLive({ ...base, env: { SOLANA_RPC_URL: "http://127.0.0.1:8899", CALIBRATION_K: "-0.1" } })).rejects.toThrow("CALIBRATION_K");
    expect(() => failpointFrom("after_lunch")).toThrow("FAILPOINT must be one of");
    await expect(loadSigner({}, "AGENT")).rejects.toThrow("is required");
    await expect(loadSigner({ AGENT_SECRET_KEY: "[1,2,3]" }, "AGENT")).rejects.toThrow("64 bytes");
    await expect(loadSigner({ AGENT_SECRET_KEY: "[]", AGENT_KEYPAIR_PATH: "/x" }, "AGENT")).rejects.toThrow("only one");
    expect([isLocalRpc("http://127.0.0.1:8899"), isLocalRpc("http://localhost:8899"), isLocalRpc("https://api.devnet.solana.com")]).toEqual([true, true, false]);
  });
});
