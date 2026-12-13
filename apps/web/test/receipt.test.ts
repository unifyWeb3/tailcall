// The guardrail receipt: canonical hash, calibration recomputation, and the keyless verifier.
// The verifier is exercised as a subprocess the way a third party would run it.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { Card } from "@tailcall/agent";
import { receiptCanonical, receiptHash, toResult, type ReceiptCore } from "../src/check.js";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/verify-receipt.mjs");
const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";

const CLEAN = { mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", top10_holders_pct: "22.4944" };
const core: ReceiptCore = {
  pool: POOL,
  base_token: MINT,
  calibration_k: "0.1",
  generated_at: "2026-12-12T07:09:00.000Z",
  model: "test-model",
  rules: [
    { rule: "LP_HOLD_1H", p_bps: 5490, raw_p_bps: 9900, b1_bps: 5000, decision: "call" },
    { rule: "NO_CRASH_1H", p_bps: 6240, raw_p_bps: 9900, b1_bps: 5833, decision: "call" },
  ],
  security: CLEAN,
};

function receiptJson(overrides: Record<string, unknown> = {}): string {
  const receipt = {
    pool: POOL,
    policy: { name: "Balanced", threshold_pct: 60 },
    decision: "BLOCK",
    rules: [
      { rule: "LP_HOLD_1H", p_pct: 54.9, threshold_pct: 60, clears_policy: false, gates: "call", failures: [], p_bps: 5490, raw_p_bps: 9900, b1_bps: 5000 },
      { rule: "NO_CRASH_1H", p_pct: 62.4, threshold_pct: 60, clears_policy: true, gates: "call", failures: [], p_bps: 6240, raw_p_bps: 9900, b1_bps: 5833 },
    ],
    calibrationK: 0.1,
    checkedAt: core.generated_at,
    programId: PROGRAM_ID,
    baseToken: MINT,
    model: "test-model",
    security: { ...CLEAN, blocks: [] },
    receiptSha256: receiptHash(core),
    ...overrides,
  };
  return JSON.stringify(receipt, null, 2);
}

async function verify(text: string): Promise<{ code: number; stdout: string }> {
  const dir = mkdtempSync(join(tmpdir(), "tailcall-receipt-"));
  const file = join(dir, "receipt.json");
  writeFileSync(file, text);
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, file]);
    return { code: 0, stdout };
  } catch (e) {
    const err = e as { code?: number; stdout?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? "" };
  }
}

describe("receipt canonical hash", () => {
  it("is deterministic and hex", () => {
    expect(receiptHash(core)).toBe(receiptHash(core));
    expect(receiptHash(core)).toMatch(/^[0-9a-f]{64}$/);
    expect(receiptCanonical(core)).toContain('"v":2');
    expect(receiptCanonical(core)).toContain('"security":["no","no","unknown","22.4944"]');
  });

  it("changes when any hashed field changes", () => {
    const tampered: ReceiptCore = { ...core, rules: core.rules.map((r, i) => (i === 0 ? { ...r, raw_p_bps: 9800 } : r)) };
    expect(receiptHash(tampered)).not.toBe(receiptHash(core));
  });

  it("toResult stamps the same hash the verifier recomputes", () => {
    const card = {
      pool: POOL,
      dex: "pumpswap",
      token_untrusted: { name: "Heartbeat", symbol: "BEAT" },
      status: "call",
      abstain_reason: null,
      generated_at: core.generated_at,
      model: "test-model",
      rules: [
        { rule: "LP_HOLD_1H", decision: "call", p_bps: 9900, failures: [] },
        { rule: "NO_CRASH_1H", decision: "call", p_bps: 9900, failures: [] },
      ],
      calls: [
        { rule: "LP_HOLD_1H", p_bps: 5490, raw_p_bps: 9900 },
        { rule: "NO_CRASH_1H", p_bps: 6240, raw_p_bps: 9900 },
      ],
      features: [
        ["mint_authority", "no"],
        ["freeze_authority", "no"],
        ["is_honeypot", "unknown"],
        ["top10_holders_pct", "22.4944"],
      ].map(([name, value]) => ({ name, value, unit: "", evidence: [], source: {} })),
      narrative: null,
      grounding: { first_pass: true, final: true },
      attribution: [],
    } as unknown as Card;
    const b1 = (rule: string): number => (rule === "LP_HOLD_1H" ? 5000 : 5833);
    const result = toResult(card, 1000, b1, MINT);
    expect(result.receipt_hash).toBe(receiptHash(core));
    expect(result.rules.map((r) => r.p_bps)).toEqual([5490, 6240]);
    expect(result.security.blocks).toEqual([]);
  });
});

describe("scripts/verify-receipt.mjs", () => {
  it("verifies a well-formed BLOCK receipt", async () => {
    const { code, stdout } = await verify(receiptJson());
    expect(code).toBe(0);
    expect(stdout).toContain("VERIFIES");
    expect(stdout).toContain("BLOCK");
  });

  it("refuses a receipt whose p was edited after the hash was taken", async () => {
    const obj = JSON.parse(receiptJson()) as { rules: { p_bps: number }[] };
    obj.rules[0]!.p_bps = 6000;
    const { code, stdout } = await verify(JSON.stringify(obj));
    expect(code).toBe(1);
    expect(stdout).toContain("REFUSED");
    expect(stdout).toContain("does not recompute");
  });

  it("refuses a receipt with a forged hash but consistent numbers", async () => {
    const obj = JSON.parse(receiptJson()) as Record<string, unknown>;
    obj["receiptSha256"] = "0".repeat(64);
    const { code, stdout } = await verify(JSON.stringify(obj));
    expect(code).toBe(1);
    expect(stdout).toContain("does not match recomputed canonical hash");
  });

  it("refuses a receipt whose security block was hidden to turn a BLOCK into a PASS", async () => {
    const dirty = { ...CLEAN, mint_authority: "yes" };
    const dirtyCore: ReceiptCore = { ...core, security: dirty };
    const honest = receiptJson({ security: { ...dirty, blocks: ["MINT_AUTHORITY_ACTIVE"] }, receiptSha256: receiptHash(dirtyCore), decision: "BLOCK" });
    expect((await verify(honest)).stdout).toContain("VERIFIES");
    const hidden = JSON.parse(honest) as { security: { mint_authority: string; blocks: string[] }; decision: string };
    hidden.security.mint_authority = "no";
    hidden.security.blocks = [];
    const forged = await verify(JSON.stringify(hidden));
    expect(forged.code).toBe(1);
    expect(forged.stdout).toContain("does not match recomputed canonical hash");
    const lied = JSON.parse(honest) as { security: { blocks: string[] } };
    lied.security.blocks = [];
    expect((await verify(JSON.stringify(lied))).stdout).toContain("security.blocks");
  });

  it("refuses a PASS on a token with an active mint authority even when the hash is recomputed", async () => {
    const dirty = { ...CLEAN, mint_authority: "yes" };
    const out = await verify(receiptJson({ security: { ...dirty, blocks: ["MINT_AUTHORITY_ACTIVE"] }, receiptSha256: receiptHash({ ...core, security: dirty }), decision: "PASS" }));
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("token security gives BLOCK");
  });

  it("refuses a receipt with no security section (the pre-gate format)", async () => {
    const old = JSON.parse(receiptJson()) as Record<string, unknown>;
    delete old["security"];
    const out = await verify(JSON.stringify(old));
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("missing field: security");
  });

  it("refuses a receipt for another program", async () => {
    const { code, stdout } = await verify(receiptJson({ programId: "11111111111111111111111111111111" }));
    expect(code).toBe(1);
    expect(stdout).toContain("programId");
  });
});
