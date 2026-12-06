// Optional calibration of the sealed p (D70). Off by default: K = 1 seals the raw p unchanged.
//   sealed p = B1 + K * (raw p - B1)
// B1 is the claim ledger's primary baseline for the rule at decision time (docs/CLAIM_LEDGER.md
// section 4): the share of YES among the rule's calls resolved before this call, in bps, clamped
// to [100, 9900], 5000 when none. K is in [0, 1] (shrinkage toward B1 only), written with at most
// four decimals, and applied in integer arithmetic so anyone can recompute the sealed p from the
// raw p, B1 and K logged in ledger/.
import { ConfigError, P_BPS_MAX, P_BPS_MIN } from "@tailcall/core";
import type { Env } from "@tailcall/data";

/** K = 1.0000, as an integer in units of 1e-4. */
export const CALIBRATION_K_OFF_E4 = 10_000;

/** CALIBRATION_K from the environment, in units of 1e-4. Unset means 1.0 (off). */
export function calibrationKFrom(env: Env): number {
  const raw = env["CALIBRATION_K"];
  if (raw === undefined || raw.trim() === "") return CALIBRATION_K_OFF_E4;
  const m = /^(0|1)(?:\.(\d{1,4}))?$/.exec(raw.trim());
  if (!m) throw new ConfigError("CALIBRATION_K must be a decimal in [0, 1] with at most 4 decimals");
  const e4 = Number(m[1]) * 10_000 + Number((m[2] ?? "").padEnd(4, "0") || "0");
  if (e4 > CALIBRATION_K_OFF_E4) throw new ConfigError("CALIBRATION_K must be at most 1");
  return e4;
}

/** sealed = b1 + round_half_away_from_zero(kE4 * (raw - b1) / 10000), clamped to [100, 9900]. */
export function calibrate(rawBps: number, b1Bps: number, kE4: number): number {
  if (kE4 === CALIBRATION_K_OFF_E4) return rawBps;
  const num = kE4 * (rawBps - b1Bps);
  const q = Math.trunc(num / 10_000);
  const r = num - q * 10_000;
  const rounded = Math.abs(r) * 2 >= 10_000 ? q + Math.sign(num) : q;
  return Math.min(P_BPS_MAX, Math.max(P_BPS_MIN, b1Bps + rounded));
}

/** The B1 baseline from counts of a rule's resolved calls (docs/CLAIM_LEDGER.md section 4). */
export function b1FromCounts(resolved: number, yes: number): number {
  if (resolved === 0) return 5000;
  // Rounded half up to a whole bps, then clamped.
  const bps = Math.floor((yes * 10_000 * 2 + resolved) / (2 * resolved));
  return Math.min(P_BPS_MAX, Math.max(P_BPS_MIN, bps));
}
