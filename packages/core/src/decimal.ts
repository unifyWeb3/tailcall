// Exact decimal arithmetic for Coingecko's decimal strings (and the shortest decimal form of
// JSON numbers). Never parseFloat on a value that decides a gate or an outcome.

export interface Dec {
  /** value = coef × 10^exp */
  readonly coef: bigint;
  readonly exp: number;
}

export class DecimalError extends Error {
  override name = "DecimalError";
}

const RE = /^(-)?(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/;
const MAX_ABS_EXP = 400;

export function parseDecimal(s: string): Dec {
  const m = RE.exec(s);
  if (!m) throw new DecimalError(`not a decimal string: ${JSON.stringify(s.slice(0, 40))}`);
  const frac = m[3] ?? "";
  const e = m[4] === undefined ? 0 : Number(m[4]);
  if (!Number.isSafeInteger(e) || Math.abs(e) > MAX_ABS_EXP) throw new DecimalError("exponent out of range");
  const mag = BigInt(`${m[2] ?? "0"}${frac}`);
  return { coef: m[1] ? -mag : mag, exp: e - frac.length };
}

/** Exact value of the shortest round-trip decimal form of a finite JSON number. */
export function decimalFromNumber(n: number): Dec {
  if (!Number.isFinite(n)) throw new DecimalError("non-finite number");
  return parseDecimal(Object.is(n, -0) ? "0" : String(n));
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const exp = Math.min(a.exp, b.exp);
  return [a.coef * 10n ** BigInt(a.exp - exp), b.coef * 10n ** BigInt(b.exp - exp), exp];
}

export function cmpDec(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function addDec(a: Dec, b: Dec): Dec {
  const [x, y, exp] = align(a, b);
  return { coef: x + y, exp };
}

export function subDec(a: Dec, b: Dec): Dec {
  const [x, y, exp] = align(a, b);
  return { coef: x - y, exp };
}

export function mulDecInt(a: Dec, k: bigint): Dec {
  return { coef: a.coef * k, exp: a.exp };
}

export function absDec(a: Dec): Dec {
  return a.coef < 0n ? { coef: -a.coef, exp: a.exp } : a;
}

export const DEC_ZERO: Dec = { coef: 0n, exp: 0 };

export function mulDec(a: Dec, b: Dec): Dec {
  return { coef: a.coef * b.coef, exp: a.exp + b.exp };
}

/** Plain decimal string (no exponent) of an exact decimal, for display and storage. */
export function decToString(a: Dec): string {
  const neg = a.coef < 0n;
  let digits = (neg ? -a.coef : a.coef).toString();
  if (a.exp >= 0) return (neg ? "-" : "") + digits + "0".repeat(a.exp);
  const scale = -a.exp;
  if (digits.length <= scale) digits = "0".repeat(scale - digits.length + 1) + digits;
  const int = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale).replace(/0+$/, "");
  return (neg && (int !== "0" || frac) ? "-" : "") + int + (frac ? `.${frac}` : "");
}
