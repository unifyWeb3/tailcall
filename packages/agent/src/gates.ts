// Gates (section 7.6, docs/CLAIM_LEDGER.md section 3). Pure: every input is passed in, so the
// result is reproducible. A gate that ran sets its bit in `ran`; a gate that passed sets it in
// `passed`. A call may be sealed only when ran = passed = ALL_GATES_MASK.
import { cmpDec, evidenceFresh, GATES, parseDecimal, referenceEligibleAt, type Candle } from "@tailcall/core";
import { BASE_NAMES } from "./endpoints.js";
import type { EvidenceSet } from "./evidenceSet.js";
import { scalarAt } from "./featurizer.js";
import type { RuleName } from "./llmSchemas.js";

export const MIN_AGE_SECS = 30 * 60;
export const MIN_RESERVE_USD = "10000";
export const MIN_QUOTE_LIQUIDITY_USD = "2500";
export const MIN_H1_BUYERS_PLUS_SELLERS = 10;
export const MIN_VERIFIED_CLAIMS = 2;
export const CREDIT_HEADROOM_FLOOR = 0.2;

export type GateName = keyof typeof GATES;

export interface GateInput {
  readonly rule: RuleName;
  /** When the call would be sent (shadow: when it is recorded). Unix ms. */
  readonly sendAtMs: number;
  readonly t0: number;
  readonly set: EvidenceSet;
  /** "user_check": a pool someone pasted into the check page. Never sealed (D84). */
  readonly source: "new_pools" | "trending_pools" | "user_check" | "other";
  readonly grounded: boolean;
  readonly verifiedClaims: number;
  /** undefined when the skeptic did not run or failed. */
  readonly skepticVeto: boolean | undefined;
  readonly headroom: number | undefined;
  readonly hasOpenCall: boolean;
  /** null while the LP coverage list is not frozen (shadow mode): the gate does not run. */
  readonly lpDexListed: boolean | null;
  /**
   * false in probe mode (constant forecaster, D67): coverage, grounding and skeptic depend on the
   * LLM, so they do not run and their bits stay clear in `ran`. Default true.
   */
  readonly llmGates?: boolean;
}

export interface GateResult {
  readonly ran: number;
  readonly passed: number;
  readonly failures: readonly { readonly gate: GateName; readonly reason: string }[];
  readonly pass: boolean;
}

const ge = (a: string | null, min: string): boolean => {
  if (a === null) return false;
  try {
    return cmpDec(parseDecimal(a), parseDecimal(min)) >= 0;
  } catch {
    return false;
  }
};

export function universeFailures(set: EvidenceSet, t0: number, source: GateInput["source"]): string[] {
  const f: string[] = [];
  const pool = set.get("pool_detail");
  if (!pool || !pool.valid) {
    const issue = pool?.issues[0];
    return [`pool detail missing or invalid${issue ? ` (${issue})` : pool && pool.status !== 200 ? ` (HTTP ${pool.status})` : ""}`];
  }
  const a = "/data/attributes";
  if (source === "other") f.push("pool did not come from new_pools or trending_pools");
  if (scalarAt(pool.json, `${a}/launchpad_details/completed`) === "false") f.push("bonding-curve pool (launchpad not completed)");
  const created = scalarAt(pool.json, `${a}/pool_created_at`);
  const createdMs = created === null ? NaN : Date.parse(created);
  if (!Number.isFinite(createdMs) || t0 * 1000 - createdMs < MIN_AGE_SECS * 1000) f.push("pool younger than 30 minutes at t0");
  if (!ge(scalarAt(pool.json, `${a}/reserve_in_usd`), MIN_RESERVE_USD)) f.push("reserve under 10,000 USD");
  if (!ge(scalarAt(pool.json, `${a}/quote_token_liquidity_usd`), MIN_QUOTE_LIQUIDITY_USD)) f.push("quote-side liquidity under 2,500 USD or missing");
  const b = scalarAt(pool.json, `${a}/transactions/h1/buyers`);
  const s = scalarAt(pool.json, `${a}/transactions/h1/sellers`);
  if (b === null || s === null || Number(b) + Number(s) < MIN_H1_BUYERS_PLUS_SELLERS) f.push("fewer than 10 buyers plus sellers in the last hour, or missing");
  return f;
}

export function candlesFrom(set: EvidenceSet): Candle[] {
  const it = set.get("ohlcv_minute");
  if (!it || !it.valid) return [];
  const list = (it.json as { data?: { attributes?: { ohlcv_list?: unknown } } }).data?.attributes?.ohlcv_list;
  return Array.isArray(list) ? (list as Candle[]) : [];
}

export function evaluateGates(i: GateInput): GateResult {
  let ran = 0;
  let passed = 0;
  const failures: { gate: GateName; reason: string }[] = [];
  const gate = (name: GateName, failReasons: string[]): void => {
    ran |= GATES[name];
    if (failReasons.length === 0) passed |= GATES[name];
    else for (const reason of failReasons) failures.push({ gate: name, reason });
  };
  const sendSec = BigInt(Math.floor(i.sendAtMs / 1000));

  const stale = [...i.set.values()].filter((it) => !evidenceFresh(BigInt(Math.floor(it.fetchedAtMs / 1000)), sendSec));
  gate("freshness", stale.length ? [`${stale.length} evidence item(s) older than 120 s at send time`] : []);
  gate("universe", universeFailures(i.set, i.t0, i.source));
  const missingBase = BASE_NAMES.filter((n) => !i.set.get(n)?.valid);
  const invalid = [...i.set.values()].filter((it) => !it.valid).map((it) => `${it.name}: ${it.issues[0] ?? "invalid"}`);
  gate("completeness", [...missingBase.map((n) => `${n} missing or invalid`), ...invalid.filter((s) => !missingBase.some((n) => s.startsWith(`${n}:`)))]);
  if (i.llmGates !== false) {
    gate("coverage", i.verifiedClaims >= MIN_VERIFIED_CLAIMS ? [] : [`fewer than ${MIN_VERIFIED_CLAIMS} verified claims`]);
    gate("grounding", i.grounded ? [] : ["a claim or numeral failed verification"]);
    gate("skeptic", i.skepticVeto === false ? [] : [i.skepticVeto === true ? "skeptic veto" : "skeptic did not return a verdict"]);
  }
  gate("creditHeadroom", i.headroom !== undefined && i.headroom >= CREDIT_HEADROOM_FLOOR ? [] : ["monthly credit headroom under 20% or unknown"]);
  gate("dedupe", i.hasOpenCall ? ["an open call exists for this pool and rule"] : []);
  if (i.rule === "NO_CRASH_1H") {
    gate("referenceCandle", referenceEligibleAt(candlesFrom(i.set), Math.floor(i.sendAtMs / 1000), i.t0) ? [] : ["no complete candle within 10 minutes before t0"]);
  }
  if (i.rule === "LP_HOLD_1H" && i.lpDexListed !== null) {
    gate("lpCoverageDex", i.lpDexListed ? [] : ["DEX not on the LP coverage list"]);
  }
  return { ran, passed, failures, pass: failures.length === 0 };
}
