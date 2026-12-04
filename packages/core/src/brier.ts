// Integer Brier score, identical to the on-chain computation.
// Prompt formula: brier_e8 = (p_bps*10^4 - outcome*10^8)^2 / 10^8.
// Because p_bps*10^4 - outcome*10^8 = 10^4 * (p_bps - outcome*10^4), the square is an exact
// multiple of 10^8, so the division never rounds: brier_e8 = (p_bps - outcome*10^4)^2.
import { P_BPS_MAX, P_BPS_MIN } from "./commitment.js";

export const BRIER_SCALE = 100_000_000n; // 1e8 = a Brier score of 1.0

export function brierE8(pBps: number, outcome: boolean): bigint {
  if (!Number.isInteger(pBps) || pBps < P_BPS_MIN || pBps > P_BPS_MAX) {
    throw new RangeError(`p_bps ${pBps} outside [${P_BPS_MIN}, ${P_BPS_MAX}]`);
  }
  const d = BigInt(pBps) - (outcome ? 10_000n : 0n);
  return d * d;
}

/** The prompt's literal formula, kept for the equivalence test and the docs. */
export function brierE8Literal(pBps: number, outcome: boolean): bigint {
  const diff = BigInt(pBps) * 10_000n - (outcome ? BRIER_SCALE : 0n);
  return (diff * diff) / BRIER_SCALE;
}
