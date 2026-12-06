// D70: CALIBRATION_K (off by default), sealed p = B1 + K * (raw p - B1), and B1 from counts.
import { describe, expect, it } from "vitest";
import { b1FromCounts, calibrate, calibrationKFrom, CALIBRATION_K_OFF_E4 } from "../src/index.js";

describe("D70 calibration", () => {
  it("CALIBRATION_K: unset or empty is 1.0 (off); a decimal in [0, 1] with up to 4 decimals; anything else refuses", () => {
    expect(calibrationKFrom({})).toBe(CALIBRATION_K_OFF_E4);
    expect(calibrationKFrom({ CALIBRATION_K: "" })).toBe(10_000);
    expect(calibrationKFrom({ CALIBRATION_K: "1" })).toBe(10_000);
    expect(calibrationKFrom({ CALIBRATION_K: "1.0" })).toBe(10_000);
    expect(calibrationKFrom({ CALIBRATION_K: "0.5" })).toBe(5_000);
    expect(calibrationKFrom({ CALIBRATION_K: "0.0125" })).toBe(125);
    expect(calibrationKFrom({ CALIBRATION_K: "0" })).toBe(0);
    for (const bad of ["1.5", "1.0001", "2", "-0.5", "0.12345", ".5", "abc", "0,5"]) expect(() => calibrationKFrom({ CALIBRATION_K: bad }), bad).toThrow(/CALIBRATION_K/);
  });

  it("K = 1 seals the raw p unchanged, whatever B1", () => {
    for (const raw of [100, 2500, 5000, 9200, 9900]) for (const b1 of [100, 5000, 9900]) expect(calibrate(raw, b1, 10_000)).toBe(raw);
  });

  it("K = 0 seals B1; K = 0.5 is halfway, rounded half away from zero, in integers", () => {
    expect(calibrate(9200, 6000, 0)).toBe(6000);
    expect(calibrate(8200, 6000, 5000)).toBe(7100);
    expect(calibrate(8201, 6000, 5000)).toBe(7101); // 1100.5 → 1101
    expect(calibrate(3801, 6000, 5000)).toBe(4900); // -1099.5 → -1100
    expect(calibrate(9900, 100, 9999)).toBe(9899); // 9799.02 → 9799
  });

  it("B1 from counts: 5000 with none resolved, else the YES share rounded half up and clamped to [100, 9900]", () => {
    expect(b1FromCounts(0, 0)).toBe(5000);
    expect(b1FromCounts(3, 1)).toBe(3333);
    expect(b1FromCounts(3, 2)).toBe(6667);
    expect(b1FromCounts(3, 3)).toBe(9900);
    expect(b1FromCounts(5, 0)).toBe(100);
  });
});
