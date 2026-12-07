// Every feature the featurizer can produce has a claim template id, and every registry row names a
// feature the featurizer produces (D80): built from a complete synthetic evidence set.
import { describe, expect, it } from "vitest";
import { CLAIM_TEMPLATES } from "@tailcall/core";
import { featurize, liquidityEventsBody, ohlcvBody, poolDetailBody, samplePools, tokenInfoBody, topHoldersBody, tradesBody, type EvidenceItem, type EvidenceName, type SyntheticPool } from "../src/index.js";

const NOW = 1_796_000_000;
const p = { ...(samplePools(NOW)[0] as SyntheticPool) };
const item = (name: EvidenceName, json: unknown): EvidenceItem => ({ name, evidenceId: `ev-${name}`, fetchId: 1, endpoint: "/x", params: {}, status: 200, fetchedAtMs: NOW * 1000, valid: true, issues: [], json });

describe("claim registry covers the featurizer (D80)", () => {
  it("the featurizer's feature names equal the registry's features", () => {
    const set = new Map<EvidenceName, EvidenceItem>([
      ["pool_detail", item("pool_detail", poolDetailBody(p))],
      ["token_info", item("token_info", tokenInfoBody(p))],
      ["ohlcv_minute", item("ohlcv_minute", ohlcvBody(p, 60, 90))],
      ["ohlcv_5m", item("ohlcv_5m", ohlcvBody(p, 300, 300))],
      ["top_holders", item("top_holders", topHoldersBody(p))],
      ["recent_trades", item("recent_trades", tradesBody(p))],
      ["liquidity_events", item("liquidity_events", liquidityEventsBody(p))],
    ] as [EvidenceName, EvidenceItem][]);
    const names = featurize(set, NOW, p.pool).map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(CLAIM_TEMPLATES.map((t) => t.feature).sort());
  });
});
