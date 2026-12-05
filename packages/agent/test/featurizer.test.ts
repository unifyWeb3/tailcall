import { describe, expect, it } from "vitest";
import { divDec, featurize, ohlcvBody, poolDetailBody, samplePools, tokenInfoBody, topHoldersBody, type EvidenceItem, type EvidenceName, type SyntheticPool } from "../src/index.js";
import { decToString } from "@tailcall/core";

const NOW = 1_796_000_000;
const p = { ...(samplePools(NOW)[0] as SyntheticPool) };
const item = (name: EvidenceName, json: unknown, valid = true): EvidenceItem => ({ name, evidenceId: `ev-${name}`, fetchId: 1, endpoint: "/x", params: {}, status: 200, fetchedAtMs: NOW * 1000, valid, issues: [], json });

describe("featurizer (pure)", () => {
  it("raw features carry evidence and pointer; values are exact strings", () => {
    const f = featurize(new Map([["pool_detail", item("pool_detail", poolDetailBody(p))]]), NOW, p.pool);
    const reserve = f.find((x) => x.name === "reserve_usd");
    expect(reserve).toMatchObject({ value: "48250.75", source: { evidence: "pool_detail", pointer: "/data/attributes/reserve_in_usd" } });
    expect(f.find((x) => x.name === "age_minutes")?.value).toBe("95");
    expect(f.find((x) => x.name === "h1_buyers_plus_sellers")?.value).toBe("62");
  });
  it("missing values are null, never 0; invalid evidence yields no features", () => {
    const body = poolDetailBody(p) as { data: { attributes: Record<string, unknown> } };
    delete body.data.attributes["locked_liquidity_percentage"];
    const f = featurize(new Map([["pool_detail", item("pool_detail", body)], ["token_info", item("token_info", tokenInfoBody(p), false)]]), NOW, p.pool);
    expect(f.find((x) => x.name === "locked_liquidity_pct")?.value).toBeNull();
    expect(f.some((x) => x.name === "gt_score")).toBe(false);
  });
  it("excludes the pool account from holder concentration", () => {
    const f = featurize(new Map([["top_holders", item("top_holders", topHoldersBody(p))]]), NOW, p.pool);
    expect(f.find((x) => x.name === "largest_holder_pct_ex_pool")?.value).toBe("6.25");
    expect(f.find((x) => x.name === "top10_pct_ex_pool")?.value).toBe("14.1");
  });
  it("candle features use only complete candles from the last hour", () => {
    const f = featurize(new Map([["ohlcv_minute", item("ohlcv_minute", ohlcvBody(p))]]), NOW, p.pool);
    expect(f.find((x) => x.name === "candles_last_60m")?.value).toBe("60");
    expect(Number(f.find((x) => x.name === "low_60m_over_last_close")?.value)).toBeLessThan(1);
  });
  it("divDec rounds half up at the scale", () => {
    expect(decToString(divDec({ coef: 2n, exp: 0 }, { coef: 3n, exp: 0 }) ?? { coef: 0n, exp: 0 })).toBe("0.6667");
    expect(divDec({ coef: 1n, exp: 0 }, { coef: 0n, exp: 0 })).toBeUndefined();
  });
});
