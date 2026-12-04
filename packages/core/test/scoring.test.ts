import { describe, expect, it } from "vitest";
import {
  assertKeyFingerprint,
  b1Bps,
  BRIER_SCALE,
  chooseT0,
  commitInTime,
  evidenceFresh,
  KeyError,
  keyFingerprint,
  scoreCallE8,
} from "../src/index.js";

describe("scoring", () => {
  it("committed but never revealed scores Brier 1.0 (worst case)", () => {
    expect(scoreCallE8({ kind: "never_revealed" })).toBe(BRIER_SCALE);
    // Worse than any revealed call can score.
    expect(scoreCallE8({ kind: "resolved", pBps: 9900, outcome: false })! < BRIER_SCALE).toBe(true);
  });
  it("unresolvable calls are excluded, resolved calls use the fixed-point Brier", () => {
    for (const code of ["GONE", "API", "INVALID", "NO_DATA"] as const) expect(scoreCallE8({ kind: "unresolvable", code })).toBeNull();
    expect(scoreCallE8({ kind: "resolved", pBps: 8200, outcome: true })).toBe(3_240_000n);
  });
  it("B1 is 5000 with no history, rounds half up and is clamped", () => {
    expect(b1Bps(0, 0)).toBe(5000);
    expect(b1Bps(1, 3)).toBe(3333);
    expect(b1Bps(2, 3)).toBe(6667);
    expect(b1Bps(0, 40)).toBe(100);
    expect(b1Bps(40, 40)).toBe(9900);
    expect(() => b1Bps(4, 3)).toThrow(RangeError);
  });
});

describe("timing", () => {
  it("t0 is the first minute boundary at least 180 s after the decision", () => {
    expect(chooseT0(1796396400n)).toBe(1796396580n); // aligned decision: exactly +180
    expect(chooseT0(1796396401n)).toBe(1796396640n);
    expect(chooseT0(1796396459n)).toBe(1796396640n);
    for (let d = 1796396400n; d < 1796396520n; d++) {
      const t0 = chooseT0(d);
      expect(t0 % 60n).toBe(0n);
      expect(t0 - d >= 180n && t0 - d < 240n).toBe(true);
    }
  });
  it("a commit after t0 is rejected; freshness is 120 s before send", () => {
    expect(commitInTime(100n, 100n)).toBe(true);
    expect(commitInTime(101n, 100n)).toBe(false);
    expect(evidenceFresh(880n, 1000n)).toBe(true);
    expect(evidenceFresh(879n, 1000n)).toBe(false);
    expect(evidenceFresh(1001n, 1000n)).toBe(false);
  });
});

describe("LEDGER_KEY fingerprint", () => {
  const key = new Uint8Array(32).fill(5);
  it("is 4 bytes of HMAC(LEDGER_KEY, tailcall/keyid/v1) and refuses a different key", () => {
    const fp = keyFingerprint(key);
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    expect(() => assertKeyFingerprint(key, fp)).not.toThrow();
    expect(() => assertKeyFingerprint(new Uint8Array(32).fill(6), fp)).toThrow(KeyError);
    expect(() => assertKeyFingerprint(key, "XYZ")).toThrow(KeyError);
  });
});
