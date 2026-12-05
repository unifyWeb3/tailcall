// D57 property test: over random pass/fail patterns and p values, only verifier-passing runs
// decide the sealed p.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { combineRuns, MIN_PASSING_RUNS, medianBps, type AnalystOutput, type AnalystRun, type RuleName } from "../src/index.js";

const RULES: RuleName[] = ["LP_HOLD_1H", "NO_CRASH_1H"];
const runOf = (grounded: boolean, lp: number, nc: number): AnalystRun => ({
  value: { calls: [{ rule: "LP_HOLD_1H", p_bps: lp }, { rule: "NO_CRASH_1H", p_bps: nc }], claims: [], summary: "" } as AnalystOutput,
  verification: { checks: [], ungrounded: grounded ? [] : ["x"], grounded },
});
const arbRun = fc.record({ grounded: fc.boolean(), lp: fc.integer({ min: 100, max: 9900 }), nc: fc.integer({ min: 100, max: 9900 }) });

describe("analyst ensemble (D57)", () => {
  it("median of the passing runs; mean rounded half up when exactly two pass", () => {
    expect(medianBps([9000, 7000, 8000])).toBe(8000);
    expect(medianBps([7000, 8001])).toBe(7501);
    expect(medianBps([100])).toBe(100);
    expect(() => medianBps([])).toThrow();
  });

  it("property: failed runs never affect p, spread or the chosen run; < 2 passing means no p", () => {
    fc.assert(
      fc.property(fc.array(arbRun, { minLength: 3, maxLength: 3 }), fc.array(fc.integer({ min: 100, max: 9900 }), { minLength: 6, maxLength: 6 }), (spec, noise) => {
        const runs = spec.map((r) => runOf(r.grounded, r.lp, r.nc));
        const passing = spec.filter((r) => r.grounded);
        const c = combineRuns(runs, RULES);
        expect(c.passing).toBe(passing.length);
        if (passing.length < MIN_PASSING_RUNS) {
          expect(c.ok).toBe(false);
          expect(c.perRule).toEqual([]);
          expect(c.chosen).toBe(-1);
          return;
        }
        expect(c.ok).toBe(true);
        const lp = c.perRule.find((e) => e.rule === "LP_HOLD_1H");
        const nc = c.perRule.find((e) => e.rule === "NO_CRASH_1H");
        expect(lp?.pBps).toBe(medianBps(passing.map((r) => r.lp)));
        expect(nc?.pBps).toBe(medianBps(passing.map((r) => r.nc)));
        expect(lp?.runs).toEqual(passing.map((r) => r.lp));
        expect(lp?.spreadBps).toBe(Math.max(...passing.map((r) => r.lp)) - Math.min(...passing.map((r) => r.lp)));
        // The sealed p lies within the passing runs' range.
        expect(lp?.pBps).toBeGreaterThanOrEqual(Math.min(...passing.map((r) => r.lp)));
        expect(lp?.pBps).toBeLessThanOrEqual(Math.max(...passing.map((r) => r.lp)));
        // The chosen run passed.
        expect(spec[c.chosen]?.grounded).toBe(true);
        // Replacing every failed run's p with anything leaves the result identical.
        const perturbed = spec.map((r, i) => (r.grounded ? runs[i] as AnalystRun : runOf(false, noise[i * 2] as number, noise[i * 2 + 1] as number)));
        expect(combineRuns(perturbed, RULES)).toEqual(c);
      }),
      { numRuns: 500, seed: 20261205 },
    );
  });
});
