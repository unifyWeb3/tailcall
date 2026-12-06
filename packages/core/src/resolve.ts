// Outcome rules of docs/CLAIM_LEDGER.md section 2, as pure functions over already-validated
// data. Every comparison is exact (decimal strings or the shortest decimal form of JSON numbers).
// The worker's resolver, the shadow runner and `pnpm recheck` all call these, so one rule text
// has one implementation.
import { addDec, cmpDec, DEC_ZERO, decimalFromNumber, mulDecInt, parseDecimal, type Dec } from "./decimal.js";
import { RULE_SPECS, RULES } from "./rules.js";
import type { UnresolvableCode } from "./scoring.js";

export type Resolution =
  | { readonly kind: "resolved"; readonly outcome: 0 | 1; readonly why: string }
  | { readonly kind: "unresolvable"; readonly code: UnresolvableCode; readonly why: string };

const yes = (why: string): Resolution => ({ kind: "resolved", outcome: 1, why });
const no = (why: string): Resolution => ({ kind: "resolved", outcome: 0, why });
const noData = (why: string): Resolution => ({ kind: "unresolvable", code: "NO_DATA", why });

/** `[ts, open, high, low, close, volume]`, ts = minute start (Unix seconds). */
export type Candle = readonly [number, number, number, number, number, number];

const MINUTE = 60;
/** The reference candle must end no more than 10 minutes before t0. */
export const REFERENCE_MAX_GAP_SECS = 600;

/** Latest candle that ended at or before `at` (ts + 60 ≤ at), or undefined. */
function latestCompleteBy(candles: readonly Candle[], at: number): Candle | undefined {
  let best: Candle | undefined;
  for (const c of candles) if (c[0] + MINUTE <= at && (best === undefined || c[0] > best[0])) best = c;
  return best;
}

/**
 * NO_CRASH_1H eligibility at decision time `d`: the latest complete candle seen by `d` must end
 * no more than 10 minutes before t0.
 */
export function referenceEligibleAt(candles: readonly Candle[], decisionTs: number, t0: number): boolean {
  const c = latestCompleteBy(candles, decisionTs);
  return c !== undefined && c[0] + MINUTE >= t0 - REFERENCE_MAX_GAP_SECS;
}

/**
 * NO_CRASH_1H (rule 2). `candles` is the 1-minute history read at resolution with
 * `before_timestamp = horizon_ts`; `truncated` is true when the response was cut at its row limit
 * before reaching back past the reference window.
 */
export function resolveNoCrash(candles: readonly Candle[], t0: number, horizonTs: number, truncated = false, floorBps?: number): Resolution {
  const thresholdBps = BigInt(floorBps ?? RULE_SPECS[RULES.NO_CRASH_1H].thresholdParam);
  const ref = latestCompleteBy(candles, t0);
  if (ref === undefined || ref[0] + MINUTE < t0 - REFERENCE_MAX_GAP_SECS) {
    return noData(truncated ? "history truncated before the reference window" : "no reference candle within 10 minutes before t0");
  }
  const window = candles.filter(([ts]) => ts >= t0 && ts <= horizonTs - MINUTE);
  if (window.length === 0) return noData("zero candles in the window");
  const p0 = decimalFromNumber(ref[4]);
  let minLow: Dec | undefined;
  for (const c of window) {
    const low = decimalFromNumber(c[3]);
    if (minLow === undefined || cmpDec(low, minLow) < 0) minLow = low;
  }
  if (minLow === undefined) return noData("zero candles in the window");
  // YES iff minLow ≥ P0 × threshold / 10000  ⇔  10000·minLow ≥ threshold·P0
  const ok = cmpDec(mulDecInt(minLow, 10_000n), mulDecInt(p0, thresholdBps)) >= 0;
  const why = `${window.length} window candles; reference candle ts ${ref[0]}`;
  return ok ? yes(why) : no(why);
}

export interface LpEvent {
  /** block_timestamp in Unix seconds. */
  readonly ts: number;
  readonly kind: "add" | "remove";
  /** `volume_in_usd` decimal string, or null when Coingecko gave none. */
  readonly volumeUsd: string | null;
}

/** Most liquidity_events pages read for one resolution. */
export const LP_PAGE_CAP = 20;

/**
 * True when pagination may stop: an event at or before t0 has been seen (events are newest
 * first), the cursor ended, or the page cap was reached.
 */
export function lpPagingDone(eventsSoFar: readonly LpEvent[], t0: number, cursorEnded: boolean, pagesRead: number): boolean {
  return cursorEnded || pagesRead >= LP_PAGE_CAP || eventsSoFar.some((e) => e.ts <= t0);
}

/**
 * LP_HOLD_1H (rule 1): gross USD removed in (t0, horizon_ts] must stay under the fixed cap.
 * `events` are every event read; `cursorEnded` says the history ended within the pages read.
 */
export function resolveLpHold(events: readonly LpEvent[], t0: number, horizonTs: number, cursorEnded: boolean, capCentsOverride?: number): Resolution {
  const capCents = BigInt(capCentsOverride ?? RULE_SPECS[RULES.LP_HOLD_1H].thresholdParam);
  const reachedT0 = cursorEnded || events.some((e) => e.ts <= t0);
  const removes = events.filter((e) => e.kind === "remove" && e.ts > t0 && e.ts <= horizonTs);
  if (removes.some((e) => e.volumeUsd === null)) return noData("a remove event in the window has no volume_in_usd");
  const removed = removes.reduce((acc, e) => addDec(acc, parseDecimal(e.volumeUsd ?? "0")), DEC_ZERO);
  // YES iff removed_usd < cap  ⇔  100·removed < cap_cents
  const under = cmpDec(mulDecInt(removed, 100n), { coef: capCents, exp: 0 }) < 0;
  const why = `${removes.length} remove events in the window`;
  if (!under) return no(why);
  if (!reachedT0) return noData(`page cap of ${LP_PAGE_CAP} reached before t0 with removals under the cap`);
  return yes(why);
}

/**
 * Candidate-threshold grid (docs/PROPOSAL_RULE_THRESHOLDS.md, fixed 2026-12-06). Recorded per
 * resolved call as outcome bits only; it never changes a registered rule.
 */
export const LP_CAP_GRID_USD = [500, 1000, 2500, 5000] as const;
export const NO_CRASH_FLOOR_GRID_PCT = [50, 60, 70, 80, 90] as const;

/** Grid value (as a string key) → outcome bit. */
export type GridOutcomes = Readonly<Record<string, 0 | 1>>;

/**
 * NO_CRASH_1H outcomes under every retention floor of the grid, or null when the registered
 * outcome is not resolved (the grid is recorded for resolved calls only).
 */
export function noCrashGrid(candles: readonly Candle[], t0: number, horizonTs: number, truncated = false): GridOutcomes | null {
  if (resolveNoCrash(candles, t0, horizonTs, truncated).kind !== "resolved") return null;
  const out: Record<string, 0 | 1> = {};
  for (const pct of NO_CRASH_FLOOR_GRID_PCT) {
    const r = resolveNoCrash(candles, t0, horizonTs, truncated, pct * 100);
    if (r.kind !== "resolved") return null;
    out[String(pct)] = r.outcome;
  }
  return out;
}

/** LP_HOLD_1H outcomes under every removal cap of the grid, or null when not resolved. */
export function lpHoldGrid(events: readonly LpEvent[], t0: number, horizonTs: number, cursorEnded: boolean): GridOutcomes | null {
  if (resolveLpHold(events, t0, horizonTs, cursorEnded).kind !== "resolved") return null;
  const out: Record<string, 0 | 1> = {};
  for (const usd of LP_CAP_GRID_USD) {
    const r = resolveLpHold(events, t0, horizonTs, cursorEnded, usd * 100);
    if (r.kind !== "resolved") return null;
    out[String(usd)] = r.outcome;
  }
  return out;
}
