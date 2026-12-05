// D57 property test: over random pass/fail patterns and p values, only verifier-passing runs
// decide the sealed p.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { combineRuns, DEFAULT_ENSEMBLE_RUNS, ensembleRunsFrom, minPassingRuns, medianBps, type AnalystOutput, type AnalystRun, type RuleName } from "../src/index.js";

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
        if (passing.length < minPassingRuns(3)) {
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

  it("ENSEMBLE_RUNS: default 1, majority rule, malformed values refused", () => {
    expect(DEFAULT_ENSEMBLE_RUNS).toBe(1);
    expect(ensembleRunsFrom({})).toBe(1);
    expect(ensembleRunsFrom({ ENSEMBLE_RUNS: "3" })).toBe(3);
    for (const bad of ["0", "6", "2.5", "three", "-1"]) expect(() => ensembleRunsFrom({ ENSEMBLE_RUNS: bad })).toThrow(/ENSEMBLE_RUNS/);
    expect([1, 2, 3, 4, 5].map(minPassingRuns)).toEqual([1, 2, 2, 3, 3]);
    // One run: it alone decides; a failed single run gives no p.
    expect(combineRuns([runOf(true, 8300, 9000)], RULES).perRule.map((e) => e.pBps)).toEqual([8300, 9000]);
    expect(combineRuns([runOf(false, 8300, 9000)], RULES).ok).toBe(false);
    // Three asked, one lost to transport, two passing: still a majority of the three.
    expect(combineRuns([runOf(true, 7000, 9000), runOf(true, 8001, 9000)], RULES, 3)).toMatchObject({ ok: true, passing: 2 });
    expect(combineRuns([runOf(true, 7000, 9000)], RULES, 3).ok).toBe(false);
  });
});
