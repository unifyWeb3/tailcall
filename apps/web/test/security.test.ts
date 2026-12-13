// Token-security gates (D91): what blocks, what does not, and that missing data never passes.
import { describe, expect, it } from "vitest";
import { securityBlocks, securityOf, type SecurityFacts } from "../src/security.js";

const clean: SecurityFacts = { mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", top10_holders_pct: "22.4944" };

describe("securityBlocks", () => {
  it("passes a token with revoked authorities, an unknown honeypot flag and spread holders", () => {
    expect(securityBlocks(clean)).toEqual([]);
    expect(securityBlocks({ ...clean, is_honeypot: "no" })).toEqual([]);
  });

  it("blocks an active mint or freeze authority", () => {
    expect(securityBlocks({ ...clean, mint_authority: "yes" })).toEqual(["MINT_AUTHORITY_ACTIVE"]);
    expect(securityBlocks({ ...clean, freeze_authority: "yes" })).toEqual(["FREEZE_AUTHORITY_ACTIVE"]);
  });

  it("blocks only an explicit honeypot flag, not CoinGecko's usual 'unknown'", () => {
    expect(securityBlocks({ ...clean, is_honeypot: "yes" })).toEqual(["HONEYPOT_FLAGGED"]);
    expect(securityBlocks({ ...clean, is_honeypot: "unknown" })).toEqual([]);
  });

  it("blocks at 50% top-10 concentration and not below", () => {
    expect(securityBlocks({ ...clean, top10_holders_pct: "50" })).toEqual(["TOP10_HOLDERS_AT_LEAST_50_PCT"]);
    expect(securityBlocks({ ...clean, top10_holders_pct: "49.99" })).toEqual([]);
  });

  it("treats missing data as a block, never a pass", () => {
    expect(securityBlocks({ ...clean, mint_authority: null })).toEqual(["SECURITY_DATA_MISSING"]);
    expect(securityBlocks({ ...clean, freeze_authority: "" })).toEqual(["SECURITY_DATA_MISSING"]);
    expect(securityBlocks({ ...clean, top10_holders_pct: null })).toEqual(["SECURITY_DATA_MISSING"]);
    expect(securityBlocks({ mint_authority: null, freeze_authority: null, is_honeypot: null, top10_holders_pct: null })).toEqual(["SECURITY_DATA_MISSING"]);
  });

  it("lists every reason that applies", () => {
    expect(securityBlocks({ mint_authority: "yes", freeze_authority: "yes", is_honeypot: "yes", top10_holders_pct: "80" })).toEqual([
      "MINT_AUTHORITY_ACTIVE",
      "FREEZE_AUTHORITY_ACTIVE",
      "HONEYPOT_FLAGGED",
      "TOP10_HOLDERS_AT_LEAST_50_PCT",
    ]);
  });
});

describe("securityOf", () => {
  it("reads the four facts from a feature list and a missing feature is missing data", () => {
    const s = securityOf([
      { name: "mint_authority", value: "no" },
      { name: "freeze_authority", value: "no" },
      { name: "top10_holders_pct", value: "12" },
    ]);
    expect(s.is_honeypot).toBeNull();
    expect(s.blocks).toEqual([]);
    expect(securityOf([]).blocks).toEqual(["SECURITY_DATA_MISSING"]);
  });
});
