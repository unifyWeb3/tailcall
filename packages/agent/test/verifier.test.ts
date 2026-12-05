import { describe, expect, it } from "vitest";
import { GATES } from "@tailcall/core";
import {
  evaluateGates,
  findNumerals,
  sanitizeUntrusted,
  ungroundedNumerals,
  verifyClaim,
  type Claim,
  type EvidenceItem,
  type EvidenceName,
  type EvidenceSet,
  type Feature,
  type GateInput,
} from "../src/index.js";

const item = (name: EvidenceName, json: unknown, valid = true, fetchedAtMs = 1_000_000): EvidenceItem => ({
  name, evidenceId: `ev-${name}`, fetchId: 1, endpoint: "/x", params: {}, status: 200, fetchedAtMs, valid, issues: valid ? [] : ["bad"], json,
});
const set = (...items: EvidenceItem[]): EvidenceSet => new Map(items.map((i) => [i.name, i]));
const pool = { data: { attributes: { reserve_in_usd: "48250.75", pool_created_at: "2026-12-06T10:00:00Z", flag: "No" } } };
const feats: Feature[] = [
  { name: "reserve_usd", kind: "numeric", value: "48250.75", unit: "USD", source: { evidence: "pool_detail", pointer: "/data/attributes/reserve_in_usd" } },
  { name: "flag", kind: "categorical", value: "No", unit: "", source: { evidence: "pool_detail", pointer: "/data/attributes/flag" } },
  { name: "created", kind: "temporal", value: "2026-12-06T10:00:00Z", unit: "", source: { evidence: "pool_detail", pointer: "/data/attributes/pool_created_at" } },
  { name: "lp_1h_removed_usd", kind: "numeric", value: "120.5", unit: "USD", source: { derivedFrom: ["liquidity_events"], formula: "f" } },
];
const claim = (o: Partial<Claim>): Claim => ({ feature: "reserve_usd", text: "t", asserted_value: "48250.75", comparator: "eq", tolerance: "0", ...o });

describe("verifier: claims", () => {
  const s = set(item("pool_detail", pool));
  const v = (c: Claim, st: EvidenceSet = s) => verifyClaim(c, st, feats);
  it("numeric eq, within the 1% tolerance cap, gte and lte bounds", () => {
    expect(v(claim({})).ok).toBe(true);
    expect(v(claim({ asserted_value: "48000", tolerance: "0.01" })).ok).toBe(true);
    expect(v(claim({ asserted_value: "47000", tolerance: "0.01" })).ok).toBe(false);
    expect(v(claim({ asserted_value: "1", tolerance: "0.5" })).reason).toMatch(/tolerance/);
    expect(v(claim({ asserted_value: "10000", comparator: "gte" })).ok).toBe(true);
    expect(v(claim({ asserted_value: "60000", comparator: "gte" })).ok).toBe(false);
    expect(v(claim({ asserted_value: "60000", comparator: "lte" })).ok).toBe(true);
  });
  it("raw features are re-read from the stored evidence, not taken from the feature list", () => {
    const tampered = [{ ...feats[0]!, value: "99999" }, ...feats.slice(1)];
    expect(verifyClaim(claim({ asserted_value: "99999" }), s, tampered).ok).toBe(false);
    expect(verifyClaim(claim({}), s, tampered).ok).toBe(true);
  });
  it("derived features are citable and checked against the code recomputation", () => {
    expect(v(claim({ feature: "lp_1h_removed_usd", asserted_value: "120.5", text: "Removed 120.5 USD in the last hour." })).ok).toBe(true);
    expect(v(claim({ feature: "lp_1h_removed_usd", asserted_value: "200" })).ok).toBe(false);
  });
  it("a claim's text may only contain its own value (the misattribution hole)", () => {
    // Text about LP removals while citing the reserve: the 120.5 is a real feature, but not this claim's.
    const c = claim({ text: "Gross liquidity removed over the last hour was 120.5 USD." });
    expect(v(c).ok).toBe(false);
    expect(v(c).reason).toMatch(/differ from the claim's own value/);
    expect(v(claim({ text: "Reserve is about $48.3k." })).ok).toBe(true);
  });
  it("rejects unknown features, invalid evidence, non-decimal values", () => {
    expect(v(claim({ feature: "nope" })).reason).toMatch(/does not exist/);
    expect(v(claim({}), set(item("pool_detail", pool, false))).reason).toMatch(/schema/);
    expect(v(claim({}), set()).ok).toBe(false);
    expect(v(claim({ asserted_value: "about 48k" })).ok).toBe(false);
    expect(v(claim({ asserted_value: "4.8e4", tolerance: "0.01" })).ok).toBe(true);
  });
  it("categorical (case-insensitive eq only, no numbers) and temporal (±60 s max)", () => {
    const cat = claim({ feature: "flag", asserted_value: "no" });
    expect(v(cat).ok).toBe(true);
    expect(v({ ...cat, comparator: "gte" }).ok).toBe(false);
    expect(v({ ...cat, text: "Flag is no for 3 days" }).ok).toBe(false);
    const tm = claim({ feature: "created", asserted_value: "2026-12-06T10:00:30Z", tolerance: "30" });
    expect(v(tm).ok).toBe(true);
    expect(v({ ...tm, tolerance: "61" }).ok).toBe(false);
    expect(v({ ...tm, tolerance: "29" }).ok).toBe(false);
  });
});

describe("verifier: numerals in text (claim C2)", () => {
  const feats: Feature[] = [
    { name: "reserve_usd", kind: "numeric", value: "48250.75", unit: "USD", source: { evidence: "pool_detail", pointer: "/x" } },
    { name: "price_change_h1_pct", kind: "numeric", value: "-12.34", unit: "%", source: { evidence: "pool_detail", pointer: "/y" } },
    { name: "age_minutes", kind: "numeric", value: "95", unit: "min", source: { derivedFrom: ["pool_detail"], formula: "f" } },
  ];
  it("parses currency, separators, suffixes and their display rounding", () => {
    expect(findNumerals("$48.3k and 48,250.75 and 1.2M").map((n) => n.raw)).toEqual(["$48.3k", "48,250.75", "1.2M"]);
  });
  it("digits inside feature names are not numerals", () => {
    expect(findNumerals("volume_h1_usd is 15400.2 and low_60m_over_last_close is 0.9").map((n) => n.raw)).toEqual(["15400.2", "0.9"]);
    // Window phrases are not data; a bare duration still is.
    expect(findNumerals("over the last 24 hours and past 60 minutes; the pool is 60 minutes old").map((n) => n.raw)).toEqual(["60"]);
  });
  it("matches feature values up to display rounding, sign-insensitive", () => {
    expect(ungroundedNumerals(["Reserve $48.3k, 48,250.75, fell 12.3% over 1h; 95 minutes old; top 10 holders"], [], feats)).toEqual([]);
  });
  it("flags invented, mis-rounded and injected numbers", () => {
    expect(ungroundedNumerals(["Reserve $48.2k"], [], feats)).toEqual(["$48.2k"]);
    expect(ungroundedNumerals(["p=9999", "about 50k", "since 2026"], [], feats)).toEqual(["9999", "50k", "2026"]);
  });
  it("registered rule constants (USD 5,000 cap, half) may be repeated", () => {
    expect(ungroundedNumerals(["Removals must stay under USD 5,000; lows above 50% (0.5) of the close."], [], feats)).toEqual([]);
  });
});

describe("untrusted text", () => {
  it("strips controls and bidi overrides, collapses space, truncates to 200 code points", () => {
    expect(sanitizeUntrusted("a\u0000b‮c\u0007\n\n d")).toBe("a b c d");
    expect(Array.from(sanitizeUntrusted("😀".repeat(300)))).toHaveLength(200);
  });
});

describe("gates", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const t0 = now / 1000 + 240;
  const goodPool = {
    data: {
      id: "solana_P",
      attributes: {
        reserve_in_usd: "10000", quote_token_liquidity_usd: "2500", pool_created_at: new Date((t0 - 1800) * 1000).toISOString(),
        transactions: { h1: { buyers: 6, sellers: 4 } },
      },
    },
  };
  const candles = { data: { attributes: { ohlcv_list: [[now / 1000 - 60, 1, 1, 1, 1, 1]] } } };
  const base = (over: Partial<GateInput> = {}, poolJson: unknown = goodPool, fetchedAt = now): GateInput => ({
    rule: "NO_CRASH_1H", sendAtMs: now, t0,
    set: set(item("pool_detail", poolJson, true, fetchedAt), item("token_info", {}, true, now), item("ohlcv_minute", candles, true, now)),
    source: "new_pools", grounded: true, verifiedClaims: 2, skepticVeto: false, headroom: 0.5, hasOpenCall: false, lpDexListed: null, ...over,
  });
  it("all pass exactly at the thresholds", () => {
    const g = evaluateGates(base());
    expect(g.failures).toEqual([]);
    expect(g.passed).toBe(g.ran);
  });
  it("each gate fails on its own condition", () => {
    const fail = (i: GateInput, gate: keyof typeof GATES): void => {
      const g = evaluateGates(i);
      expect(g.pass).toBe(false);
      expect(g.failures.map((f) => f.gate)).toContain(gate);
      expect(g.passed & GATES[gate]).toBe(0);
    };
    fail(base({}, goodPool, now - 121_000), "freshness");
    fail(base({}, { data: { ...goodPool.data, attributes: { ...goodPool.data.attributes, reserve_in_usd: "9999.99" } } }), "universe");
    fail(base({}, { data: { ...goodPool.data, attributes: { ...goodPool.data.attributes, quote_token_liquidity_usd: null } } }), "universe");
    fail(base({}, { data: { ...goodPool.data, attributes: { ...goodPool.data.attributes, transactions: { h1: { buyers: 5, sellers: 4 } } } } }), "universe");
    fail(base({ t0: t0 - 1 }), "universe");
    fail(base({ source: "other" }), "universe");
    fail(base({ verifiedClaims: 1 }), "coverage");
    fail(base({ grounded: false }), "grounding");
    fail(base({ skepticVeto: true }), "skeptic");
    fail(base({ skepticVeto: undefined }), "skeptic");
    fail(base({ headroom: 0.19 }), "creditHeadroom");
    fail(base({ headroom: undefined }), "creditHeadroom");
    fail(base({ hasOpenCall: true }), "dedupe");
    fail(base({ rule: "LP_HOLD_1H", lpDexListed: false }), "lpCoverageDex");
    fail({ ...base(), set: set(item("pool_detail", goodPool, true, now), item("ohlcv_minute", candles, true, now)) }, "completeness");
    fail({ ...base(), set: set(item("pool_detail", goodPool, true, now), item("token_info", {}, true, now), item("ohlcv_minute", { data: { attributes: { ohlcv_list: [[t0 - 720, 1, 1, 1, 1, 1]] } } }, true, now)) }, "referenceCandle");
  });
  it("LP coverage gate does not run while the list is unfrozen; reference gate only for NO_CRASH", () => {
    const g = evaluateGates(base({ rule: "LP_HOLD_1H", lpDexListed: null }));
    expect(g.ran & GATES.lpCoverageDex).toBe(0);
    expect(g.ran & GATES.referenceCandle).toBe(0);
  });
});
