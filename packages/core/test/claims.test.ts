import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLAIM_REGISTRY_V1_COUNT, CLAIM_TEMPLATES, claimIdsOf, ClaimRegistryError } from "../src/index.js";

const doc = readFileSync(fileURLToPath(new URL("../../../docs/CLAIM_REGISTRY.md", import.meta.url)), "utf8");
const block = /<!-- registry:begin -->([\s\S]*?)<!-- registry:end -->/.exec(doc)?.[1] ?? "";
const docRows = [...block.matchAll(/^\| (\d+) \| `([a-z0-9_]+)` \|$/gm)].map((m) => ({ id: Number(m[1]), feature: m[2] }));

describe("claim template registry (D80, docs/CLAIM_REGISTRY.md)", () => {
  it("docs/CLAIM_REGISTRY.md equals the code, ids run 1..n with no gap, features are unique", () => {
    expect(docRows).toEqual(CLAIM_TEMPLATES.map((t) => ({ id: t.id, feature: t.feature })));
    expect(CLAIM_TEMPLATES.map((t) => t.id)).toEqual(CLAIM_TEMPLATES.map((_, i) => i + 1));
    expect(new Set(CLAIM_TEMPLATES.map((t) => t.feature)).size).toBe(CLAIM_TEMPLATES.length);
    expect(CLAIM_TEMPLATES.length).toBeLessThanOrEqual(255);
  });

  it("append-only: rows 1-42 (registry v1) are frozen by hash", () => {
    const v1 = CLAIM_TEMPLATES.slice(0, CLAIM_REGISTRY_V1_COUNT).map((t) => `${t.id}:${t.feature}`).join("\n");
    expect(createHash("sha256").update(v1).digest("hex")).toBe("7c2983523dd549e044b1376ca4cea0e32e57cbbaa04f8a0492ccfbaaab03908e");
  });

  it("claimIdsOf: sorted, de-duplicated, unregistered features and more than 8 templates refused", () => {
    expect(claimIdsOf(["lp_1h_removed_usd", "reserve_usd", "mint_authority", "reserve_usd"])).toEqual([1, 25, 41]);
    expect(claimIdsOf([])).toEqual([]);
    expect(() => claimIdsOf(["not_a_feature"])).toThrow(ClaimRegistryError);
    expect(() => claimIdsOf(CLAIM_TEMPLATES.slice(0, 9).map((t) => t.feature))).toThrow("at most 8");
  });
});
