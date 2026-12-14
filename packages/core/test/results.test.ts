import { describe, expect, it } from "vitest";
import { bootstrapBss, categoryAt, computeResults, mulberry32, ratio6, resultsBytes, type ChainCallView } from "../src/index.js";

// Hand-computed example (docs/CLAIM_LEDGER.md section 4, D72). Four LP_HOLD_1H calls, each resolved
// before the next t0:
//   c1 p 8000, YES; B1 = 5000 (none before)       model (8000-10000)^2 = 4,000,000   B1 25,000,000
//   c2 p 7000, YES; B1 = 1/1 -> 9900 (clamped)     model 9,000,000                     B1 10,000
//   c3 p 6000, NO;  B1 = 2/2 -> 9900               model 36,000,000                    B1 98,010,000
//   c4 p 3000, NO;  B1 = 2/3 -> 6667 (half up)     model 9,000,000                     B1 44,448,889
// Σmodel = 58,000,000; ΣB1 = 167,468,889; BSS = 1 - 58,000,000/167,468,889 = 0.653667 (6 dp)
// w = 4/(4+20) = 0.166667; bss_shrunk = w × BSS = 0.108945 (exact product, then rounded)
// vs B0 (25,000,000 each): 1 - 58/100 = 0.42
// B1 leave-one-out: YES calls get 1/3 -> 3333, NO calls 2/3 -> 6667: 1 - 58,000,000/177,795,556 = 0.673783
const call = (i: number, p: number, o: boolean, extra: Partial<ChainCallView> = {}): ChainCallView => ({
  call_id: String(100 + i),
  rule_id: 1,
  t0: i * 5000,
  horizon_ts: i * 5000 + 3600,
  committed_ts: i * 5000 - 100,
  revealed_ts: i * 5000 + 3600,
  final_ts: i * 5000 + 4200,
  status: "Resolved",
  p_bps: p,
  outcome: o,
  reason_code: 0,
  ...extra,
});
const calls = [call(1, 8000, true), call(2, 7000, true), call(3, 6000, false), call(4, 3000, false)];
const base = { program: "P", agent_pda: "A", calls_committed: 4, ledger_records: 4, grounding: null, chaos: null } as const;

describe("results.json (M5)", () => {
  it("hand-computed BSS, w and bss_shrunk", () => {
    const r = computeResults({ ...base, as_of: 30_000, calls }) as { rules: Record<string, Record<string, unknown>>; calls: { b1_bps: number }[]; claims: Record<string, { status: string }> };
    const lp = r.rules["LP_HOLD_1H"] ?? {};
    expect(r.calls.map((c) => c.b1_bps)).toEqual([5000, 9900, 9900, 6667]);
    expect(lp).toMatchObject({ resolved: 4, yes: 2, no: 2, bs_model_e8: "14500000", bss: 0.653667, w: 0.166667, bss_shrunk: 0.108945, bss_vs_b0: 0.42, bss_b1_leave_one_out: 0.673783, evaluable: false });
    expect(r.claims["C1"]?.status).toBe("not evaluable");
    expect(r.claims["C5"]?.status).toBe("not evaluable");
  });

  it("state as of a time: later reveals and resolutions are not seen; never revealed scores 1.0", () => {
    expect(categoryAt(calls[0] as ChainCallView, 4_000)).toBeNull(); // committed at 4900
    expect(categoryAt(calls[0] as ChainCallView, 9_000)).toBe("pending");
    expect(categoryAt(calls[0] as ChainCallView, 9_200)).toBe("resolved");
    const silent = call(5, 5000, false, { status: "Committed", revealed_ts: 0, final_ts: 0, outcome: null });
    expect(categoryAt(silent, 25_000 + 3600 + 21_599)).toBe("pending");
    expect(categoryAt(silent, 25_000 + 3600 + 21_600)).toBe("never_revealed");
    const r = computeResults({ ...base, as_of: 60_000, calls: [...calls, silent], calls_committed: 5, ledger_records: 4 }) as { rules: Record<string, Record<string, unknown>>; calls: { category: string; brier_e8: string | null; p_bps: number | null }[] };
    expect(r.rules["LP_HOLD_1H"]).toMatchObject({ never_revealed: ["105"], scored: 5, resolved: 4 });
    expect(r.calls[4]).toMatchObject({ category: "never_revealed", brier_e8: "100000000", p_bps: null });
  });

  it("byte-identical for the same input; the bootstrap is seeded", () => {
    const a = resultsBytes(computeResults({ ...base, as_of: 30_000, calls }));
    expect(resultsBytes(computeResults({ ...base, as_of: 30_000, calls: [...calls].reverse() }))).toBe(a);
    const g = mulberry32(20261204);
    // Reference values from an independent Python implementation of mulberry32.
    expect([g(), g(), g()]).toEqual([2_074_268_187, 2_737_902_542, 1_494_826_685]);
    const ci = bootstrapBss([4n, 9n, 36n, 9n].map((x) => x * 1_000_000n), [25_000_000n, 10_000n, 98_010_000n, 44_448_889n]);
    expect(ci && ci.lo <= 0.653667 && 0.653667 <= ci.hi).toBe(true);
    expect(ratio6(-1n, 3n)).toBe(-0.333333);
    expect(ratio6(2n, 3n)).toBe(0.666667);
  });

  it("claim status rules: supported, inconclusive, falsified; C4 counts", () => {
    const many = (pFor: (yes: boolean, i: number) => number): ChainCallView[] =>
      Array.from({ length: 40 }, (_, i) => call(i + 1, pFor(i % 2 === 0, i), i % 2 === 0));
    const sharp = computeResults({ ...base, as_of: 10_000_000, calls: many((y) => (y ? 9500 : 500)), calls_committed: 40, ledger_records: 40 }) as { claims: Record<string, { status: string; provisional?: boolean }> };
    expect(sharp.claims["C1"]).toMatchObject({ status: "supported", provisional: true });
    expect(sharp.claims["C4"]).toMatchObject({ status: "supported" });
    const bad = computeResults({ ...base, as_of: 10_000_000, calls: many((y) => (y ? 500 : 9500)), calls_committed: 41, ledger_records: 40 }) as { claims: Record<string, { status: string }> };
    expect(bad.claims["C1"]?.status).toBe("falsified");
    expect(bad.claims["C4"]?.status).toBe("falsified");
    // A call committed but not yet revealed has no record by design: C4 still holds.
    const sealedLate = call(41, 5000, false, { status: "Committed", revealed_ts: 0, final_ts: 0, outcome: null, committed_ts: 9_999_000, t0: 9_999_100, horizon_ts: 10_002_700 });
    const open_ = computeResults({ ...base, as_of: 10_000_000, calls: [...many((y) => (y ? 9500 : 500)), sealedLate], calls_committed: 41, ledger_records: 40 }) as { claims: Record<string, { status: string; counts_match?: boolean }> };
    expect(open_.claims["C4"]).toMatchObject({ status: "supported", counts_match: true });
    const missing = computeResults({ ...base, as_of: 10_000_000, calls: many((y) => (y ? 9500 : 500)), calls_committed: 40, ledger_records: 39 }) as { claims: Record<string, { status: string }> };
    expect(missing.claims["C4"]?.status).toBe("falsified");
  });
});
