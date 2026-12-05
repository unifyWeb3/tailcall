// Verifier (section 7.4): code checks every claim against the stored evidence, and every numeral
// in published text against a verified claim or a code-computed feature (claim C2). Anything it
// cannot match is rejected; ungrounded prose never ships.
import { absDec, cmpDec, mulDec, parseDecimal, subDec, type Dec } from "@tailcall/core";
import type { EvidenceSet } from "./evidenceSet.js";
import { scalarAt, type Feature } from "./featurizer.js";
import type { Claim } from "./llmSchemas.js";

/** Largest relative tolerance a numeric claim may use. */
export const MAX_REL_TOLERANCE: Dec = { coef: 1n, exp: -2 };
/** Largest tolerance, in seconds, of a temporal claim. */
export const MAX_TIME_TOLERANCE_SECS = 60;

export interface ClaimCheck {
  readonly claim: Claim;
  readonly ok: boolean;
  /** The cited feature, when it exists. */
  readonly feature: Feature | null;
  readonly actual: string | null;
  readonly reason: string;
}

const tryDec = (s: string): Dec | undefined => {
  try {
    return parseDecimal(s.trim());
  } catch {
    return undefined;
  }
};

/**
 * Checks one claim. The cited feature must exist in `features`; a raw feature's value is read
 * again from the stored evidence at its pointer, a derived one is the code recomputation in
 * `features`. Numerals in the claim's own text must match the claim's own asserted value.
 */
export function verifyClaim(claim: Claim, set: EvidenceSet, features: readonly Feature[]): ClaimCheck {
  const f = features.find((x) => x.name === claim.feature) ?? null;
  const reject = (reason: string, actual: string | null = null): ClaimCheck => ({ claim, ok: false, feature: f, actual, reason });
  if (!f) return reject(`feature ${claim.feature} does not exist`);
  let actual: string | null;
  if ("pointer" in f.source) {
    const item = set.get(f.source.evidence);
    if (!item || !item.valid) return reject(`evidence ${f.source.evidence} missing or failed its schema check`);
    actual = scalarAt(item.json, f.source.pointer);
  } else {
    actual = f.value;
  }
  if (actual === null) return reject(`feature ${f.name} has no value`);

  const ok = (): ClaimCheck => {
    const a = tryDec(claim.asserted_value);
    const own = findNumerals(claim.text);
    if (own.length && (a === undefined || !own.every((n) => numeralMatches(n, a)))) return reject(`text numbers ${own.map((n) => n.raw).join(", ")} differ from the claim's own value`, actual);
    return { claim, ok: true, feature: f, actual, reason: "matches" };
  };

  if (f.kind === "numeric") {
    const a = tryDec(claim.asserted_value);
    const v = tryDec(actual);
    const tol = claim.tolerance.trim() === "" ? { coef: 0n, exp: 0 } : tryDec(claim.tolerance);
    if (a === undefined) return reject("asserted value is not a plain decimal", actual);
    if (v === undefined) return reject("feature value is not numeric", actual);
    if (tol === undefined || tol.coef < 0n || cmpDec(tol, MAX_REL_TOLERANCE) > 0) return reject("tolerance must be a decimal between 0 and 0.01", actual);
    const c = cmpDec(v, a);
    const match = claim.comparator === "gte" ? c >= 0 : claim.comparator === "lte" ? c <= 0 : cmpDec(absDec(subDec(a, v)), mulDec(tol, absDec(v))) <= 0;
    return match ? ok() : reject(`feature holds ${actual}`, actual);
  }

  if (f.kind === "categorical") {
    if (claim.comparator !== "eq") return reject("a categorical claim must use eq", actual);
    if (findNumerals(claim.text).length) return reject("a categorical claim's text may not contain numbers", actual);
    return actual.trim().toLowerCase() === claim.asserted_value.trim().toLowerCase() ? { claim, ok: true, feature: f, actual, reason: "matches" } : reject(`feature holds ${actual}`, actual);
  }

  const at = Date.parse(claim.asserted_value);
  const av = Date.parse(actual);
  const tolS = claim.tolerance.trim() === "" ? 0 : Number(claim.tolerance);
  if (!Number.isFinite(at) || !Number.isFinite(av)) return reject("temporal values must be ISO times", actual);
  if (!Number.isInteger(tolS) || tolS < 0 || tolS > MAX_TIME_TOLERANCE_SECS) return reject(`time tolerance must be 0..${MAX_TIME_TOLERANCE_SECS} s`, actual);
  if (findNumerals(claim.text).length) return reject("a temporal claim's text may not contain numbers", actual);
  const match = claim.comparator === "gte" ? av >= at : claim.comparator === "lte" ? av <= at : Math.abs(av - at) <= tolS * 1000;
  return match ? { claim, ok: true, feature: f, actual, reason: "matches" } : reject(`feature holds ${actual}`, actual);
}

// Fixed vocabulary that contains digits but asserts no data value: window names and rule names.
const STRUCTURAL = /\b(?:LP_HOLD_1H|NO_CRASH_1H|m5|h1|h6|h24|1h|5m|6h|24h|1-hour|one-hour|top[\s_-]?10|top[\s_-]?20|(?:last|past|previous|over) (?:1|5|6|24|60) (?:hours?|minutes?))\b/gi;
const NUMERAL = /(-?)\$?(\d[\d,]*(?:\.\d+)?)\s?([kKmMbB](?![a-zA-Z]))?/g;
const SUFFIX: Record<string, number> = { k: 3, m: 6, b: 9 };

export interface Numeral {
  readonly raw: string;
  readonly value: Dec;
  /** Half a unit in the last displayed digit: the rounding a display may legitimately apply. */
  readonly halfUnit: Dec;
}

// snake_case identifiers (feature names such as volume_h1_usd or low_60m_over_last_close) name a
// value; their digits are not data.
const IDENTIFIER = /\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g;

export function findNumerals(text: string): Numeral[] {
  const out: Numeral[] = [];
  for (const m of text.replace(IDENTIFIER, " ").replace(STRUCTURAL, " ").matchAll(NUMERAL)) {
    const digits = (m[2] ?? "").replace(/,/g, "");
    const decimals = digits.includes(".") ? (digits.split(".")[1] ?? "").length : 0;
    const shift = SUFFIX[(m[3] ?? "").toLowerCase()] ?? 0;
    const base = parseDecimal(`${m[1] ?? ""}${digits}`);
    out.push({ raw: m[0].trim(), value: { coef: base.coef, exp: base.exp + shift }, halfUnit: { coef: 5n, exp: -decimals - 1 + shift } });
  }
  return out;
}

/** True when `n` equals `v` up to the rounding its display implies (sign ignored: "fell 12%"). */
export function numeralMatches(n: Numeral, v: Dec): boolean {
  return cmpDec(absDec(subDec(absDec(n.value), absDec(v))), n.halfUnit) <= 0;
}

/**
 * Registered rule constants (docs/CLAIM_LEDGER.md section 2) that the rule text itself states:
 * LP_HOLD's USD 5,000 cap and NO_CRASH's half (0.5, 50%). They are not data, so text may repeat them.
 */
export const RULE_CONSTANTS: readonly Dec[] = [parseDecimal("5000"), parseDecimal("0.5"), parseDecimal("50")];

/** Numerals in `texts` that match no verified claim value, no feature value and no rule constant. */
export function ungroundedNumerals(texts: readonly string[], verified: readonly ClaimCheck[], features: readonly Feature[]): string[] {
  const pool: Dec[] = [...RULE_CONSTANTS];
  for (const c of verified) {
    if (!c.ok || c.feature?.kind !== "numeric") continue;
    const a = tryDec(c.claim.asserted_value);
    if (a) pool.push(a);
  }
  for (const f of features) {
    if (f.kind !== "numeric" || f.value === null) continue;
    const v = tryDec(f.value);
    if (v) pool.push(v);
  }
  const bad: string[] = [];
  for (const t of texts) for (const n of findNumerals(t)) if (!pool.some((v) => numeralMatches(n, v))) bad.push(n.raw);
  return bad;
}

export interface Verification {
  readonly checks: readonly ClaimCheck[];
  readonly ungrounded: readonly string[];
  readonly grounded: boolean;
}

/** All claims verified and every numeral in the summary and claim texts grounded. */
export function verifyAll(claims: readonly Claim[], summary: string, set: EvidenceSet, features: readonly Feature[]): Verification {
  const checks = claims.map((c) => verifyClaim(c, set, features));
  const ungrounded = ungroundedNumerals([summary, ...claims.map((c) => c.text)], checks, features);
  return { checks, ungrounded, grounded: checks.every((c) => c.ok) && ungrounded.length === 0 };
}
