// Client for the `tailcall` program (programs/tailcall/src/lib.rs): instruction encoding, PDAs and
// account decoding. Anchor conventions: an instruction starts with sha256("global:<name>")[0..8],
// an account with sha256("account:<Name>")[0..8]; arguments and fields are Borsh, little-endian.
// The call bytes, call_id and commitment come from @tailcall/core, so the program and the worker
// share one specification (docs/HASHING.md).
import { AccountRole, address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { sha256, utf8 } from "@tailcall/core";

export const PROGRAM_ID = address("3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** Program error names in declaration order; Anchor numbers them from 6000. */
export const PROGRAM_ERRORS = [
  "NameLength", "UnknownRule", "T0NotMinuteAligned", "CommitAfterT0", "HorizonTooFar", "NotCommitted", "NotRevealed",
  "CallBytesLength", "CallBytesVersion", "CallBytesClaims", "RuleMismatch", "WindowMismatch", "PMismatch", "POutOfRange",
  "ThresholdMismatch", "CallIdMismatch", "CommitmentMismatch", "NotResolver", "BeforeHorizon", "BeforeGrace", "UnknownReason", "Overflow",
] as const;
export type ProgramErrorName = (typeof PROGRAM_ERRORS)[number];
export const programErrorCode = (name: ProgramErrorName): number => 6000 + PROGRAM_ERRORS.indexOf(name);

const ixDisc = (name: string): Uint8Array => sha256(utf8(`global:${name}`)).slice(0, 8);
const accDisc = (name: string): Uint8Array => sha256(utf8(`account:${name}`)).slice(0, 8);
const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();

/** Minimal Borsh writer. */
class W {
  private readonly parts: Uint8Array[] = [];
  bytes(b: Uint8Array): this {
    this.parts.push(b);
    return this;
  }
  private num(n: bigint | number, size: 1 | 2 | 4 | 8, signed = false): this {
    const b = new Uint8Array(size);
    const dv = new DataView(b.buffer);
    if (size === 1) dv.setUint8(0, Number(n));
    else if (size === 2) dv.setUint16(0, Number(n), true);
    else if (size === 4) dv.setUint32(0, Number(n), true);
    else if (signed) dv.setBigInt64(0, BigInt(n), true);
    else dv.setBigUint64(0, BigInt(n), true);
    return this.bytes(b);
  }
  u8(n: number): this { return this.num(n, 1); }
  u16(n: number): this { return this.num(n, 2); }
  u32(n: number): this { return this.num(n, 4); }
  u64(n: bigint): this { return this.num(n, 8); }
  i64(n: bigint): this { return this.num(n, 8, true); }
  bool(b: boolean): this { return this.u8(b ? 1 : 0); }
  fixed(b: Uint8Array, len: number): this {
    if (b.length !== len) throw new Error(`expected ${len} bytes, got ${b.length}`);
    return this.bytes(b);
  }
  vec(b: Uint8Array): this { return this.u32(b.length).bytes(b); }
  str(s: string): this { return this.vec(utf8(s)); }
  addr(a: Address): this { return this.bytes(new Uint8Array(addrEnc.encode(a))); }
  done(): Uint8Array {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

/** Minimal Borsh reader. */
class R {
  private o = 0;
  private readonly dv: DataView;
  constructor(private readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  take(n: number): Uint8Array {
    if (this.o + n > this.b.length) throw new Error("account data too short");
    const s = this.b.slice(this.o, this.o + n);
    this.o += n;
    return s;
  }
  u8(): number { return this.take(1)[0] as number; }
  u16(): number { const v = this.dv.getUint16(this.o, true); this.o += 2; return v; }
  u32(): number { const v = this.dv.getUint32(this.o, true); this.o += 4; return v; }
  u64(): bigint { const v = this.dv.getBigUint64(this.o, true); this.o += 8; return v; }
  i64(): bigint { const v = this.dv.getBigInt64(this.o, true); this.o += 8; return v; }
  u128(): bigint { const lo = this.u64(); const hi = this.u64(); return (hi << 64n) | lo; }
  addr(): Address { return addrDec.decode(this.take(32)); }
  str(): string { return new TextDecoder().decode(this.take(this.u32())); }
}

export async function agentPda(authority: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: PROGRAM_ID, seeds: [utf8("agent"), addrEnc.encode(authority)] });
  return pda;
}

export async function callPda(agent: Address, callId: bigint): Promise<Address> {
  const id = new W().u64(callId).done();
  const [pda] = await getProgramDerivedAddress({ programAddress: PROGRAM_ID, seeds: [utf8("call"), addrEnc.encode(agent), id] });
  return pda;
}

const signerMeta = (s: TransactionSigner, writable: boolean) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s });
const meta = (a: Address, writable: boolean) => ({ address: a, role: writable ? AccountRole.WRITABLE : AccountRole.READONLY });

export function initAgentIx(authority: TransactionSigner, agent: Address, name: string, resolver: Address): Instruction {
  return { programAddress: PROGRAM_ID, accounts: [signerMeta(authority, true), meta(agent, true), meta(SYSTEM_PROGRAM, false)], data: new W().bytes(ixDisc("init_agent")).str(name).addr(resolver).done() };
}

export interface CommitArgs {
  readonly callId: bigint;
  readonly commitment: Uint8Array;
  /** Zeros in terms-safe mode. */
  readonly evidenceRoot: Uint8Array;
  readonly evidenceCount: number;
  readonly ruleId: number;
  readonly horizonTs: bigint;
}

export function commitCallIx(authority: TransactionSigner, agent: Address, call: Address, a: CommitArgs): Instruction {
  const data = new W().bytes(ixDisc("commit_call")).u64(a.callId).fixed(a.commitment, 32).fixed(a.evidenceRoot, 32).u16(a.evidenceCount).u8(a.ruleId).i64(a.horizonTs).done();
  return { programAddress: PROGRAM_ID, accounts: [signerMeta(authority, true), meta(agent, true), meta(call, true), meta(SYSTEM_PROGRAM, false)], data };
}

export function revealCallIx(relayer: TransactionSigner, agent: Address, call: Address, callId: bigint, callBytes: Uint8Array, salt: Uint8Array, pBps: number): Instruction {
  const data = new W().bytes(ixDisc("reveal_call")).u64(callId).vec(callBytes).fixed(salt, 32).u16(pBps).done();
  return { programAddress: PROGRAM_ID, accounts: [signerMeta(relayer, false), meta(agent, true), meta(call, true)], data };
}

export function resolveCallIx(resolver: TransactionSigner, agent: Address, call: Address, callId: bigint, outcome: boolean, resolutionEvidenceHash: Uint8Array): Instruction {
  const data = new W().bytes(ixDisc("resolve_call")).u64(callId).bool(outcome).fixed(resolutionEvidenceHash, 32).done();
  return { programAddress: PROGRAM_ID, accounts: [signerMeta(resolver, false), meta(agent, true), meta(call, true)], data };
}

export function markUnresolvableIx(resolver: TransactionSigner, agent: Address, call: Address, callId: bigint, reasonCode: number): Instruction {
  const data = new W().bytes(ixDisc("mark_unresolvable")).u64(callId).u8(reasonCode).done();
  return { programAddress: PROGRAM_ID, accounts: [signerMeta(resolver, false), meta(agent, true), meta(call, true)], data };
}

export interface AgentAccount {
  readonly authority: Address;
  readonly resolver: Address;
  readonly name: string;
  readonly callsCommitted: bigint;
  readonly callsRevealed: bigint;
  readonly callsResolved: bigint;
  readonly callsUnresolvable: bigint;
  readonly brierSumE8: bigint;
  readonly wins: bigint;
  readonly lastCommitSlot: bigint;
}

export const CALL_STATUS = ["Committed", "Revealed", "Resolved", "Unresolvable"] as const;
export type CallStatus = (typeof CALL_STATUS)[number];

export interface CallAccount {
  readonly agent: Address;
  readonly callId: bigint;
  readonly commitment: Uint8Array;
  readonly evidenceRoot: Uint8Array;
  readonly evidenceCount: number;
  readonly ruleId: number;
  readonly t0: bigint;
  readonly horizonTs: bigint;
  readonly committedTs: bigint;
  readonly committedSlot: bigint;
  readonly status: CallStatus;
  readonly pBps: number;
  readonly outcome: boolean | null;
  readonly resolutionEvidenceHash: Uint8Array;
  readonly reasonCode: number;
  readonly revealedTs: bigint;
  readonly finalTs: bigint;
}

function checkDisc(data: Uint8Array, name: string): R {
  const r = new R(data);
  const d = r.take(8);
  const want = accDisc(name);
  if (!d.every((x, i) => x === want[i])) throw new Error(`not a ${name} account`);
  return r;
}

export function decodeAgent(data: Uint8Array): AgentAccount {
  const r = checkDisc(data, "Agent");
  return { authority: r.addr(), resolver: r.addr(), name: r.str(), callsCommitted: r.u64(), callsRevealed: r.u64(), callsResolved: r.u64(), callsUnresolvable: r.u64(), brierSumE8: r.u128(), wins: r.u64(), lastCommitSlot: r.u64() };
}

export function decodeCall(data: Uint8Array): CallAccount {
  const r = checkDisc(data, "Call");
  const agent = r.addr();
  const callId = r.u64();
  const commitment = r.take(32);
  const evidenceRoot = r.take(32);
  const evidenceCount = r.u16();
  const ruleId = r.u8();
  const t0 = r.i64();
  const horizonTs = r.i64();
  const committedTs = r.i64();
  const committedSlot = r.u64();
  const status = CALL_STATUS[r.u8()];
  if (status === undefined) throw new Error("unknown call status");
  const pBps = r.u16();
  const outcome = r.u8() === 1 ? r.u8() === 1 : null;
  return { agent, callId, commitment, evidenceRoot, evidenceCount, ruleId, t0, horizonTs, committedTs, committedSlot, status, pBps, outcome, resolutionEvidenceHash: r.take(32), reasonCode: r.u8(), revealedTs: r.i64(), finalTs: r.i64() };
}

/** Program error name from a failed transaction's text (custom error codes 6000+), if any. */
export function programErrorOf(text: string): ProgramErrorName | undefined {
  const m = /custom program error: 0x([0-9a-f]+)|"Custom":\s*(\d+)|Custom\((\d+)\)/i.exec(text);
  if (!m) return undefined;
  const n = m[1] !== undefined ? parseInt(m[1], 16) : Number(m[2] ?? m[3]);
  return PROGRAM_ERRORS[n - 6000];
}
