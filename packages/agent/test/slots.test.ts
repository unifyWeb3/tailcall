import { describe, expect, it } from "vitest";
import { fillSlots, type Feature } from "../src/index.js";

const src = { evidence: "pool_detail", pointer: "/x" } as unknown as Feature["source"];
const F = (name: string, value: string | null, unit: string, kind: Feature["kind"] = "numeric"): Feature => ({ name, kind, value, unit, source: src });
const features = [F("reserve_usd", "48250.75", "USD"), F("age_minutes", "95", "count"), F("mint_authority", "no", "yes/no", "categorical")];

describe("fillSlots", () => {
  it("fills slots with the formatted value", () => {
    expect(fillSlots("Reserve {{reserve_usd}}, {{age_minutes}} minutes, mint renounced: {{mint_authority}}.", features)).toEqual({
      ok: true,
      text: "Reserve $48,250.75, 95 minutes, mint renounced: no.",
    });
  });
  it("passes text with no slots", () => {
    expect(fillSlots("Flow looks steady.", features)).toEqual({ ok: true, text: "Flow looks steady." });
  });
  it("rejects a digit", () => expect(fillSlots("Pool is 95 minutes old.", features).ok).toBe(false));
  it("rejects a percent sign", () => expect(fillSlots("Holders are concentrated %", features).ok).toBe(false));
  it("rejects a dollar sign", () => expect(fillSlots("Reserve is $ large", features).ok).toBe(false));
  it("rejects an address", () => expect(fillSlots("See So11111111111111111111111111111111111111112 here", features).ok).toBe(false));
  it("rejects the word all, case-insensitively, but not inside a word", () => {
    expect(fillSlots("ALL liquidity stays", features).ok).toBe(false);
    expect(fillSlots("The pool is small", features).ok).toBe(true);
  });
  it("rejects an unknown slot", () => {
    expect(fillSlots("Value {{nope}}", features)).toEqual({ ok: false, reason: "unknown slot nope" });
  });
  it("rejects a slot whose feature has no value", () => {
    expect(fillSlots("Value {{x}}", [F("x", null, "USD")]).ok).toBe(false);
  });
});
