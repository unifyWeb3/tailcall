// RFC 8785 JSON Canonicalization Scheme.
// Why hand-written: it is ~30 lines, must run unchanged in the browser verifier, and a
// dependency here would be one more thing a judge has to trust.

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export class CanonicalizationError extends Error {
  override name = "CanonicalizationError";
}

function serializeNumber(n: number): string {
  if (!Number.isFinite(n)) throw new CanonicalizationError(`non-finite number ${String(n)}`);
  // ECMAScript Number::toString is exactly what RFC 8785 section 3.2.2.3 specifies; -0 becomes "0".
  return Object.is(n, -0) ? "0" : JSON.stringify(n);
}

/** Compare by UTF-16 code units, as RFC 8785 section 3.2.3 requires (not by code points or locale). */
function compareUtf16(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return serializeNumber(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v)).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareUtf16);
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
    }
    default:
      throw new CanonicalizationError(`unsupported type ${typeof value}`);
  }
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}
