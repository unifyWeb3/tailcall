import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { lpPagingDone, referenceEligibleAt, resolveLpHold, resolveNoCrash, type Candle, type LpEvent } from "../src/index.js";

const T0 = 1_796_000_400; // minute-aligned
const H = T0 + 3600;
const c = (ts: number, low: number, close = 1): Candle => [ts, close, Math.max(close, low), low, close, 10];

describe("NO_CRASH_1H", () => {
  it("YES when the window low stays at or above half the reference close", () => {
    const r = resolveNoCrash([c(T0 + 600, 0.5), c(T0, 0.9), c(T0 - 60, 1, 1)], T0, H);
    expect(r).toMatchObject({ kind: "resolved", outcome: 1 });
  });
  it("NO when any window low is below half the reference", () => {
    const r = resolveNoCrash([c(T0 + 3540, 0.49999999), c(T0 - 60, 1, 1)], T0, H);
    expect(r).toMatchObject({ kind: "resolved", outcome: 0 });
  });
  it("ignores the candle starting at horizon_ts and candles before t0", () => {
    const r = resolveNoCrash([c(H, 0.01), c(T0 + 60, 0.8), c(T0 - 60, 0.01, 1)], T0, H);
    expect(r).toMatchObject({ kind: "resolved", outcome: 1 });
  });
  it("reference is the latest candle ending at or before t0, within 10 minutes", () => {
    // candle at T0-660 ends at T0-600: allowed; at T0-720 ends at T0-660: too old
    expect(resolveNoCrash([c(T0 + 60, 0.6), c(T0 - 660, 1, 1)], T0, H)).toMatchObject({ kind: "resolved", outcome: 1 });
    expect(resolveNoCrash([c(T0 + 60, 0.6), c(T0 - 720, 1, 1)], T0, H)).toMatchObject({ kind: "unresolvable", code: "NO_DATA" });
  });
  it("zero window candles is NO_DATA, never YES", () => {
    expect(resolveNoCrash([c(T0 - 60, 1, 1)], T0, H)).toMatchObject({ kind: "unresolvable", code: "NO_DATA" });
  });
  it("compares exactly at the boundary (0.5 × 0.3 = 0.15)", () => {
    expect(resolveNoCrash([c(T0, 0.15), c(T0 - 60, 0.3, 0.3)], T0, H)).toMatchObject({ outcome: 1 });
    expect(resolveNoCrash([c(T0, 0.14999999999999999), c(T0 - 60, 0.3, 0.3)], T0, H)).toMatchObject({ kind: "resolved" });
  });
  it("eligibility at decision time uses only candles complete by d", () => {
    const d = T0 - 180;
    expect(referenceEligibleAt([c(d - 60, 1)], d, T0)).toBe(true);
    expect(referenceEligibleAt([c(T0 - 720, 1)], d, T0)).toBe(false);
    expect(referenceEligibleAt([c(d, 1)], d, T0)).toBe(false); // not complete by d
  });
});

const ev = (ts: number, kind: "add" | "remove", usd: string | null): LpEvent => ({ ts, kind, volumeUsd: usd });

describe("LP_HOLD_1H", () => {
  it("YES under 5000 gross; adds never offset removals", () => {
    expect(resolveLpHold([ev(T0 + 10, "remove", "4999.99"), ev(T0 + 5, "add", "100000"), ev(T0 - 5, "add", "1")], T0, H, false)).toMatchObject({ outcome: 1 });
    expect(resolveLpHold([ev(T0 + 10, "remove", "3000"), ev(T0 + 20, "remove", "2000"), ev(T0 + 30, "add", "9000"), ev(T0, "add", "1")], T0, H, false)).toMatchObject({ outcome: 0 });
  });
  it("window is (t0, horizon]: events at t0 and after horizon do not count", () => {
    expect(resolveLpHold([ev(H + 1, "remove", "99999"), ev(H, "remove", "100"), ev(T0, "remove", "99999")], T0, H, false)).toMatchObject({ outcome: 1 });
  });
  it("empty window is YES once t0 is reached or history ended", () => {
    expect(resolveLpHold([], T0, H, true)).toMatchObject({ outcome: 1 });
  });
  it("page cap before t0: NO if removals already reach the cap, else NO_DATA", () => {
    expect(resolveLpHold([ev(T0 + 100, "remove", "6000")], T0, H, false)).toMatchObject({ kind: "resolved", outcome: 0 });
    expect(resolveLpHold([ev(T0 + 100, "remove", "10")], T0, H, false)).toMatchObject({ kind: "unresolvable", code: "NO_DATA" });
  });
  it("a window removal with null volume is NO_DATA", () => {
    expect(resolveLpHold([ev(T0 + 1, "remove", null), ev(T0 - 1, "add", "1")], T0, H, true)).toMatchObject({ code: "NO_DATA" });
    expect(resolveLpHold([ev(T0 + 1, "add", null), ev(T0 - 1, "add", "1")], T0, H, true)).toMatchObject({ outcome: 1 });
  });
  it("paging stops at an event at or before t0, cursor end, or 20 pages", () => {
    expect(lpPagingDone([ev(T0, "add", "1")], T0, false, 1)).toBe(true);
    expect(lpPagingDone([ev(T0 + 1, "add", "1")], T0, false, 19)).toBe(false);
    expect(lpPagingDone([ev(T0 + 1, "add", "1")], T0, false, 20)).toBe(true);
    expect(lpPagingDone([], T0, true, 1)).toBe(true);
  });
  it("property: adding an add event never changes the outcome; adding a window removal never turns NO into YES", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: -100, max: 3700 }), fc.integer({ min: 0, max: 3000 }))), fc.integer({ min: 1, max: 3600 }), (rems, at) => {
        const base = [...rems.map(([dt, v]) => ev(T0 + dt, "remove", String(v))), ev(T0 - 1, "add", "1")];
        const r0 = resolveLpHold(base, T0, H, false);
        expect(resolveLpHold([...base, ev(T0 + at, "add", "123456")], T0, H, false)).toEqual(r0);
        const r1 = resolveLpHold([...base, ev(T0 + at, "remove", "1")], T0, H, false);
        if (r0.kind === "resolved" && r0.outcome === 0) expect(r1).toMatchObject({ outcome: 0 });
      }),
    );
  });
});
