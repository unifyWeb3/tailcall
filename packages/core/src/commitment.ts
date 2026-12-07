// Sealed-call commitment. Exact byte layout is specified in docs/HASHING.md and mirrored by
// the Anchor program. All fields are integers: no floats ever enter a hash. The call bytes hold
// our own decision only: never a Coingecko value or a hash of one (build prompt directive 5).
import { DOMAIN } from "./name.js";
import { sha256, utf8 } from "./hash.js";
import { isRuleId, RULE_SPECS, type RuleId } from "./rules.js";

export const P_BPS_MIN = 100;
export const P_BPS_MAX = 9900;
export const CALL_BYTES_VERSION = 1;
export const MAX_CLAIMS = 8;
// version, rule_id, pool, t0, horizon_ts, p_bps, threshold_param, model_id_hash, gate_bits, claim_count, claim_ids
export const CALL_BYTES_LEN = 1 + 1 + 32 + 8 + 8 + 2 + 4 + 32 + 2 + 1 + MAX_CLAIMS;

export class CommitmentError extends Error {
  override name = "CommitmentError";
}

export interface SealedCall {
  readonly ruleId: RuleId;
  /** 32-byte pool address (base58-decoded by the caller). */
  readonly pool: Uint8Array;
  /** Unix seconds, minute-aligned: start of the outcome window. */
  readonly t0: bigint;
  /** Unix seconds: end of the outcome window, t0 + the rule's horizon. */
  readonly horizonTs: bigint;
  /** Probability of YES in basis points, [100, 9900]. */
  readonly pBps: number;
  /** Rule threshold; must equal the rule's pre-registered value. Unit set by rule_id. */
  readonly thresholdParam: number;
  /** sha256 of our model descriptor string (defined in M2). Never Coingecko data. */
  readonly modelIdHash: Uint8Array;
  /** Bitmask of the gates that ran and passed (rules.ts GATES). */
  readonly gateBits: number;
  /** Claim template ids (ours), strictly ascending, 1..255, at most 8. */
  readonly claimIds: readonly number[];
}

function uint(n: number, bits: 16 | 32, what: string): number {
  const max = bits === 16 ? 0xffff : 0xffffffff;
  if (!Number.isInteger(n) || n < 0 || n > max) throw new CommitmentError(`${what} must be a u${bits}, got ${n}`);
  return n;
}

function i64(n: bigint, what: string): bigint {
  if (n < -(1n << 63n) || n >= 1n << 63n) throw new CommitmentError(`${what} out of i64 range`);
  return n;
}

function bytes32(b: Uint8Array, what: string): Uint8Array {
  if (b.length !== 32) throw new CommitmentError(`${what} must be 32 bytes, got ${b.length}`);
  return b;
}

export function validateCall(c: SealedCall): void {
  if (!isRuleId(c.ruleId)) throw new CommitmentError(`unknown rule id ${String(c.ruleId)}`);
  const spec = RULE_SPECS[c.ruleId];
  if (c.t0 % 60n !== 0n) throw new CommitmentError("t0 must be minute-aligned");
  if (c.horizonTs - c.t0 !== BigInt(spec.horizonSecs)) throw new CommitmentError(`horizon_ts must be t0 + ${spec.horizonSecs}`);
  if (!Number.isInteger(c.pBps) || c.pBps < P_BPS_MIN || c.pBps > P_BPS_MAX) {
    throw new CommitmentError(`p_bps ${c.pBps} outside [${P_BPS_MIN}, ${P_BPS_MAX}]`);
  }
  if (c.thresholdParam !== spec.thresholdParam) {
    throw new CommitmentError(`threshold_param ${c.thresholdParam} is not the registered ${spec.thresholdParam} for ${spec.name}`);
  }
  if (c.claimIds.length > MAX_CLAIMS) throw new CommitmentError(`at most ${MAX_CLAIMS} claim ids`);
  c.claimIds.forEach((id, i) => {
    if (!Number.isInteger(id) || id < 1 || id > 255) throw new CommitmentError(`claim id ${id} outside 1..255`);
    if (i > 0 && id <= (c.claimIds[i - 1] ?? 0)) throw new CommitmentError("claim ids must be strictly ascending");
  });
}

export function canonicalCallBytes(c: SealedCall): Uint8Array {
  validateCall(c);
  const out = new Uint8Array(CALL_BYTES_LEN);
  const dv = new DataView(out.buffer);
  let o = 0;
  out[o++] = CALL_BYTES_VERSION;
  out[o++] = c.ruleId;
  out.set(bytes32(c.pool, "pool"), o); o += 32;
  dv.setBigInt64(o, i64(c.t0, "t0"), true); o += 8;
  dv.setBigInt64(o, i64(c.horizonTs, "horizon_ts"), true); o += 8;
  dv.setUint16(o, uint(c.pBps, 16, "p_bps"), true); o += 2;
  dv.setUint32(o, uint(c.thresholdParam, 32, "threshold_param"), true); o += 4;
  out.set(bytes32(c.modelIdHash, "model_id_hash"), o); o += 32;
  dv.setUint16(o, uint(c.gateBits, 16, "gate_bits"), true); o += 2;
  out[o++] = c.claimIds.length;
  c.claimIds.forEach((id, i) => { out[o + i] = id; });
  o += MAX_CLAIMS;
  if (o !== CALL_BYTES_LEN) throw new CommitmentError("internal: layout length mismatch");
  return out;
}

export function u64le(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new CommitmentError("call_id out of u64 range");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

/**
 * call_id = first 8 bytes (little-endian u64) of
 * sha256("tailcall/v1/call-id" || agent(32) || pool(32) || rule_id(1) || window_start(8, LE i64)).
 * Deterministic, so a retried commit derives the same PDA and is a no-op instead of a duplicate.
 */
export function deriveCallId(agent: Uint8Array, pool: Uint8Array, ruleId: RuleId, windowStart: bigint): bigint {
  const ws = new Uint8Array(8);
  new DataView(ws.buffer).setBigInt64(0, i64(windowStart, "window_start"), true);
  const h = sha256(utf8(DOMAIN.callId), bytes32(agent, "agent"), bytes32(pool, "pool"), new Uint8Array([ruleId]), ws);
  return new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
}

/**
 * commitment = sha256("tailcall/v1/commit" || agent(32) || call_id(8, LE) || canonical_call_bytes(99) || salt(32)).
 * The agent pubkey inside the preimage is what stops another agent from claiming this commitment.
 */
export function commitment(agent: Uint8Array, callId: bigint, call: SealedCall, salt: Uint8Array): Uint8Array {
  return sha256(utf8(DOMAIN.commit), bytes32(agent, "agent"), u64le(callId), canonicalCallBytes(call), bytes32(salt, "salt"));
}

/**
 * Inverse of canonicalCallBytes. Strict: the bytes must re-encode to themselves (version, layout,
 * rule registry, zero padding), so a call can only be read one way.
 */
export function parseCallBytes(b: Uint8Array): SealedCall {
  if (b.length !== CALL_BYTES_LEN) throw new CommitmentError(`call bytes must be ${CALL_BYTES_LEN} bytes, got ${b.length}`);
  if (b[0] !== CALL_BYTES_VERSION) throw new CommitmentError(`unknown call bytes version ${String(b[0])}`);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ruleId = b[1] as number;
  if (!isRuleId(ruleId)) throw new CommitmentError(`unknown rule id ${ruleId}`);
  const count = b[90] as number;
  if (count > MAX_CLAIMS) throw new CommitmentError(`claim count ${count} above ${MAX_CLAIMS}`);
  const c: SealedCall = {
    ruleId,
    pool: b.slice(2, 34),
    t0: dv.getBigInt64(34, true),
    horizonTs: dv.getBigInt64(42, true),
    pBps: dv.getUint16(50, true),
    thresholdParam: dv.getUint32(52, true),
    modelIdHash: b.slice(56, 88),
    gateBits: dv.getUint16(88, true),
    claimIds: [...b.slice(91, 91 + count)],
  };
  const again = canonicalCallBytes(c);
  if (!again.every((x, i) => x === b[i])) throw new CommitmentError("call bytes are not canonical");
  return c;
}
