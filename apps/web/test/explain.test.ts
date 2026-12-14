// The explainer: every reason names its number, its limit and its source; a PASS lists what it cleared.
import { describe, expect, it } from "vitest";
import { explain, explainAll, type ExplainRule } from "../src/explain.js";
import { securityOf } from "../src/security.js";

const clean = securityOf([{ name: "mint_authority", value: "no" }, { name: "freeze_authority", value: "no" }, { name: "is_honeypot", value: "unknown" }, { name: "top10_holders_pct", value: "22.4944" }]);
const rules: ExplainRule[] = [
  { rule: "LP_HOLD_1H", decision: "call", p_bps: 5490, raw_p_bps: 9900, b1_bps: 5000, failures: [] },
  { rule: "NO_CRASH_1H", decision: "call", p_bps: 6240, raw_p_bps: 9900, b1_bps: 5833, failures: [] },
];
const base = { rules, security: clean, abstain_reason: null, calibration_k: "0.1" };

describe("explain", () => {
  it("names the number, the limit and the calibration behind a probability block", () => {
    const w = explain(base, "balanced");
    expect(w.decision).toBe("BLOCK");
    expect(w.reasons).toHaveLength(1);
    expect(w.reasons[0]?.text).toContain("LP_HOLD_1H is 54.9%, below the Balanced limit of 60%");
    expect(w.reasons[0]?.text).toContain("analyst said 99.0%");
    expect(w.reasons[0]?.text).toContain("K = 0.1");
    expect(w.cleared.some((c) => c.includes("NO_CRASH_1H 62.4% clears"))).toBe(true);
  });

  it("flips with the policy and lists what a PASS cleared, security included", () => {
    expect(explain(base, "conservative").reasons).toHaveLength(2);
    const pass = explain(base, "speculative");
    expect(pass.decision).toBe("PASS");
    expect(pass.reasons).toEqual([]);
    expect(pass.cleared.join(" ")).toContain("no token security block");
    expect(pass.cleared.join(" ")).toContain("honeypot flag unknown");
    expect(pass.cleared.join(" ")).toContain("top 10 holders 22.5% (limit 50%)");
    expect(Object.keys(explainAll(base))).toEqual(["conservative", "balanced", "speculative"]);
  });

  it("explains a security block with its value and its CoinGecko source, even when probabilities clear", () => {
    const dirty = securityOf([{ name: "mint_authority", value: "yes" }, { name: "freeze_authority", value: "no" }, { name: "is_honeypot", value: "yes" }, { name: "top10_holders_pct", value: "63" }]);
    const w = explain({ ...base, security: dirty }, "speculative");
    expect(w.decision).toBe("BLOCK");
    expect(w.reasons.map((r) => r.code)).toEqual(["MINT_AUTHORITY_ACTIVE", "HONEYPOT_FLAGGED", "TOP10_HOLDERS_AT_LEAST_50_PCT"]);
    expect(w.reasons[0]?.text).toContain("mint_authority = yes");
    expect(w.reasons[2]?.text).toContain("63.0%");
    expect(w.reasons.every((r) => r.source.includes("/tokens/{address}/info"))).toBe(true);
  });

  it("explains a missing forecast in plain words, without the pipeline's gate name", () => {
    const none = explain({ ...base, abstain_reason: "analyst returned no valid answer (HTTP 500)", rules: [{ ...rules[0]!, p_bps: null, raw_p_bps: null }, rules[1]!] }, "speculative");
    expect(none.decision).toBe("BLOCK");
    expect(none.reasons[0]?.code).toBe("NO_FORECAST");
    expect(none.reasons[0]?.text).toContain("the model did not return a usable answer");
    expect(none.reasons[0]?.text).not.toContain("analyst returned no valid answer");
    const gated = explain({ ...base, rules: [{ ...rules[0]!, decision: "gated", failures: ["claim not grounded"] }, rules[1]!] }, "speculative");
    expect(gated.reasons.find((r) => r.code === "GATE_BLOCKED")?.text).toContain("checks before sealing");
    expect(gated.reasons.find((r) => r.code === "GATE_BLOCKED")?.text).toContain("claim not grounded");
  });
});
