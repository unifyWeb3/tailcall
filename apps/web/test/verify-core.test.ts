// The shared verifier core (apps/web/public/verify-core.js): one implementation behind the browser
// page, the CLI and the MCP tool. These tests pin the verdicts; receipt.test.ts and price.test.ts
// still run the CLI as a subprocess, the way a third party would.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildPriceReceipt, type PriceReference } from "../src/price.js";
import { PROGRAM_ID, verifyReceipt } from "../public/verify-core.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

interface PoolReceipt {
  pool: string;
  policy: { name: string; threshold_pct: number };
  decision: "PASS" | "BLOCK";
  rules: { rule: string; p_bps: number; p_pct: number }[];
  security: { blocks: string[]; mint_authority: string | null; freeze_authority: string | null; is_honeypot: string | null; top10_holders_pct: string | null };
  programId: string;
  receiptSha256: string;
  [key: string]: unknown;
}

// The receipt the verifier page loads as its example: a real production check, copied from the
// live app on 2026-12-13. `now` sits just after it so the age warning is deterministic.
const REAL = JSON.parse(readFileSync(join(ROOT, "apps/web/public/example-receipt.json"), "utf8")) as PoolReceipt;
const NOW = Date.parse("2026-12-13T19:55:00.000Z");

async function verify(r: unknown): Promise<{ kind: string; failures: string[]; warnings: string[] }> {
  return verifyReceipt(r, sha256, { now: NOW });
}

function copy(): PoolReceipt {
  return structuredClone(REAL);
}

describe("pool receipts", () => {
  it("accepts the real receipt the page ships as its example", async () => {
    const out = await verify(REAL);
    expect(out.kind).toBe("pool_check");
    expect(out.failures).toEqual([]);
    expect(out.warnings).toEqual([]);
    expect(REAL.programId).toBe(PROGRAM_ID);
  });

  it("refuses a flipped decision by recomputation (the decision is derived, not hashed)", async () => {
    const r = copy();
    r.decision = r.decision === "PASS" ? "BLOCK" : "PASS";
    const out = await verify(r);
    expect(out.failures).toHaveLength(1);
    expect(out.failures[0]).toMatch(new RegExp(`^decision is ${r.decision}, recomputation from rules`));
  });

  it("refuses an edited calibrated p", async () => {
    const r = copy();
    const first = r.rules[0];
    if (!first) throw new Error("the example receipt has no rules");
    first.p_bps += 100;
    const out = await verify(r);
    expect(out.failures.some((f) => f.includes("LP_HOLD_1H: p_bps") && f.includes("does not recompute from raw"))).toBe(true);
    expect(out.failures.some((f) => f.includes("p_pct") && f.includes("does not match p_bps"))).toBe(true);
  });

  it("refuses a security block that was edited out", async () => {
    const r = copy();
    r.security.blocks = [];
    const out = await verify(r);
    expect(out.failures.some((f) => f.startsWith("security.blocks") && f.includes("SECURITY_DATA_MISSING"))).toBe(true);
  });

  it("refuses a receipt with the security facts removed (pre-gate receipts)", async () => {
    const r = copy();
    delete (r as { security?: unknown }).security;
    const out = await verify(r);
    expect(out.failures).toContain("missing field: security");
  });

  it("refuses a different program and a hash-only edit", async () => {
    const wrongProgram = copy();
    wrongProgram.programId = "11111111111111111111111111111111";
    expect((await verify(wrongProgram)).failures.some((f) => f.startsWith("programId is"))).toBe(true);

    const wrongHash = copy();
    wrongHash.receiptSha256 = "0".repeat(64);
    const out = await verify(wrongHash);
    expect(out.failures).toHaveLength(1);
    expect(out.failures[0]).toContain("does not match recomputed canonical hash");
  });

  it("rejects JSON that is not an object", async () => {
    expect((await verify([])).failures).toEqual(["receipt is not a JSON object"]);
    expect((await verify(null)).failures).toEqual(["receipt is not a JSON object"]);
  });
});

describe("price receipts", () => {
  const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
  const CHECKED = "2026-12-13T12:00:00.000Z";
  const ref: PriceReference = { price_usd: "1.00", reserve_usd: "250000", last_trade_ts: Math.floor(Date.parse(CHECKED) / 1000) - 30, fetched_at: CHECKED };
  const receipt = () => buildPriceReceipt({ token: MINT, quote_price_usd: "1.01", max_gap_bps: 300 }, ref, CHECKED);
  const now = { now: Date.parse("2026-12-13T12:01:00.000Z") };

  it("accepts an honest receipt", async () => {
    const out = await verifyReceipt(receipt(), sha256, now);
    expect(out).toEqual({ kind: "price_check", failures: [], warnings: [] });
  });

  it("refuses a quote edited after the receipt was issued", async () => {
    const r = { ...receipt(), quote_price_usd: "1.50" };
    const out = await verifyReceipt(r, sha256, now);
    expect(out.failures.some((f) => f.startsWith("gap_bps") && f.includes("does not recompute"))).toBe(true);
    expect(out.failures.some((f) => f.includes("receiptSha256") && f.includes("canonical hash"))).toBe(true);
  });

  it("warns on an old price but still verifies", async () => {
    const out = await verifyReceipt(receipt(), sha256, { now: Date.parse("2026-12-13T12:30:00.000Z") });
    expect(out.failures).toEqual([]);
    expect(out.warnings[0]).toContain("minutes old");
  });
});

describe("surfaces", () => {
  it("keeps the browser page on the same core file", () => {
    const html = readFileSync(join(ROOT, "apps/web/public/verify.html"), "utf8");
    expect(html).toContain('from "./verify-core.js"');
    expect(html).not.toMatch(/<script src=/);
  });
});
