// Evidence records ("extracts"): the few values a call uses, with endpoint, params and fetch time.
// Terms-safe mode (build prompt directive 5): records, leaves and roots are INTERNAL integrity
// checks inside the 24h cache window. They are never published unless PUBLISH_EVIDENCE_HASHES=true
// (config.ts), which stays false until docs/TERMS.md records Coingecko's written yes.
// The leaf is sha256(0x00 || JCS(record)).
import { canonicalBytes } from "./jcs.js";
import { leafHash } from "./merkle.js";
import { resolvePointer } from "./pointer.js";

export const EVIDENCE_RECORD_VERSION = 1;

export type ProviderKind = "key" | "keyless" | "replay" | "x402";
export type ExtractValue = string | boolean | null;

export interface EvidenceRecord {
  readonly v: typeof EVIDENCE_RECORD_VERSION;
  readonly evidence_id: string;
  readonly provider: ProviderKind;
  readonly endpoint: string;
  readonly params: Readonly<Record<string, string>>;
  readonly status: number;
  readonly fetched_at: string;
  readonly values: Readonly<Record<string, ExtractValue>>;
}

export class ExtractError extends Error {
  override name = "ExtractError";
}

/**
 * Numbers become their ECMAScript string form so no float is ever hashed (engineering rule 7).
 * Objects and arrays are refused: an extract must point at a scalar.
 */
export function toExtractValue(v: unknown, pointer: string): ExtractValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new ExtractError(`non-finite number at ${pointer}`);
    return Object.is(v, -0) ? "0" : String(v);
  }
  throw new ExtractError(`pointer ${pointer} does not resolve to a scalar`);
}

export function extractValues(body: unknown, pointers: readonly string[]): Record<string, ExtractValue> {
  const out: Record<string, ExtractValue> = {};
  for (const p of pointers) out[p] = toExtractValue(resolvePointer(body, p), p);
  return out;
}

export function recordBytes(r: EvidenceRecord): Uint8Array {
  return canonicalBytes(r);
}

export function recordLeaf(r: EvidenceRecord): Uint8Array {
  return leafHash(recordBytes(r));
}
