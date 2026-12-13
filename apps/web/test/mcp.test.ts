// The MCP surface: protocol handshake, tool list, check_pool and verify_receipt. check_pool runs
// against a fake check; the receipt it returns must pass the same offline verifier a third party uses.
import { describe, expect, it } from "vitest";
import { receiptHash, type ReceiptCore } from "../src/check.js";
import { buildPriceReceipt } from "../src/price.js";
import { guardrailReceipt, handleRpc, type McpDeps } from "../src/mcp.js";
import type { SecurityBlock } from "../src/security.js";


interface Rpc {
  result: {
    protocolVersion?: string;
    capabilities?: { tools: unknown };
    serverInfo?: { name: string };
    tools?: { name: string; inputSchema: unknown }[];
    content: { text: string }[];
    isError?: boolean;
  };
  error?: { code: number };
}
interface Payload {
  decision: string;
  combined_decision?: string;
  why: { decision: string; reasons: { text: string }[]; cleared: string[] };
  receipt: { rules: { p_bps: number | null }[]; receiptSha256: string; programId: string };
  verdict: string;
  failures: string[];
}

const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
const CLEAN = { mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", top10_holders_pct: "22.4944" };
const core: ReceiptCore = {
  pool: POOL,
  base_token: MINT,
  calibration_k: "0.1",
  generated_at: new Date().toISOString(),
  model: "test-model",
  rules: [
    { rule: "LP_HOLD_1H", p_bps: 5490, raw_p_bps: 9900, b1_bps: 5000, decision: "call" },
    { rule: "NO_CRASH_1H", p_bps: 6240, raw_p_bps: 9900, b1_bps: 5833, decision: "call" },
  ],
  security: CLEAN,
};
const result = {
  ok: true as const,
  pool: POOL,
  base_token: MINT,
  model: "test-model",
  generated_at: core.generated_at,
  calibration_k: "0.1",
  receipt_hash: receiptHash(core),
  security: { ...CLEAN, blocks: [] as SecurityBlock[] },
  rules: core.rules.map((r) => ({ ...r, failures: [] as string[] })),
};
const deps: McpDeps = {
  check: async (pool) => (pool === POOL ? { status: 200, body: result } : { status: 400, body: { ok: false, error: "That is not a Solana pool address." } }),
  price: async (token, quote, maxGap) => {
    if (token !== MINT) return { status: 400, body: { ok: false, error: "token must be a Solana token mint address." } };
    const ref = { price_usd: "1.00", reserve_usd: "5000", last_trade_ts: Math.floor(Date.now() / 1000), fetched_at: new Date().toISOString() };
    return { status: 200, body: { ok: true, receipt: buildPriceReceipt({ token, quote_price_usd: String(quote), max_gap_bps: Number(maxGap ?? 300) }, ref, new Date().toISOString()) } };
  },
};
const call = (method: string, params?: unknown, notification = false) => handleRpc({ jsonrpc: "2.0", ...(notification ? {} : { id: 1 }), method, ...(params === undefined ? {} : { params }) }, "1.2.3.4", deps);
const payload = (r: unknown): Payload => JSON.parse((r as unknown as Rpc).result.content[0]!.text) as Payload;

describe("MCP protocol", () => {
  it("initializes, echoing a supported protocol version and advertising tools", async () => {
    const r = (await call("initialize", { protocolVersion: "2025-03-26" })) as unknown as Rpc;
    expect(r.result.protocolVersion).toBe("2025-03-26");
    expect(r.result.capabilities!.tools).toEqual({});
    expect(r.result.serverInfo!.name).toBe("tailcall");
    const other = (await call("initialize", { protocolVersion: "1999-01-01" })) as unknown as Rpc;
    expect(other.result.protocolVersion).toBe("2025-06-18");
  });

  it("lists both tools with input schemas, answers ping, ignores notifications", async () => {
    const r = (await call("tools/list")) as unknown as Rpc;
    expect(r.result.tools!.map((t) => t.name)).toEqual(["check_pool", "check_trade_price", "verify_receipt"]);
    expect(r.result.tools!.every((t) => t.inputSchema)).toBe(true);
    expect(((await call("ping")) as unknown as Rpc).result).toEqual({});
    expect(await call("notifications/initialized", undefined, true)).toBeNull();
  });

  it("rejects unknown methods and malformed messages with JSON-RPC errors", async () => {
    expect(((await call("nope")) as unknown as Rpc).error!.code).toBe(-32601);
    expect(((await handleRpc("x", "ip", deps)) as unknown as Rpc).error!.code).toBe(-32600);
    expect(((await call("tools/call", {})) as unknown as Rpc).error!.code).toBe(-32602);
  });
});

describe("check_pool", () => {
  it("returns a Balanced BLOCK receipt that the offline verifier accepts", async () => {
    const r = await call("tools/call", { name: "check_pool", arguments: { pool: POOL } });
    const out = payload(r);
    expect(out.decision).toBe("BLOCK"); // 54.9% is under 60%
    expect(out.receipt.programId).toBeDefined();
    const v = payload(await call("tools/call", { name: "verify_receipt", arguments: { receipt: out.receipt } }));
    expect(v.verdict).toBe("VERIFIES");
  });

  it("policy changes the decision but never the numbers or the hash", async () => {
    const spec = payload(await call("tools/call", { name: "check_pool", arguments: { pool: POOL, policy: "speculative" } }));
    expect(spec.decision).toBe("PASS");
    expect(spec.receipt.receiptSha256).toBe(result.receipt_hash);
    expect(payload(await call("tools/call", { name: "verify_receipt", arguments: { receipt: JSON.stringify(spec.receipt) } })).verdict).toBe("VERIFIES");
  });

  it("an active mint authority blocks under every policy, and the receipt still verifies", async () => {
    const dirty = { ...CLEAN, mint_authority: "yes" };
    const risky = { ...result, security: { ...dirty, blocks: ["MINT_AUTHORITY_ACTIVE" as SecurityBlock] }, receipt_hash: receiptHash({ ...core, security: dirty }) };
    const r = guardrailReceipt(risky, "speculative");
    expect(r["decision"]).toBe("BLOCK");
    const v = payload(await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "verify_receipt", arguments: { receipt: r } } }, "ip", deps));
    expect(v.verdict).toBe("VERIFIES");
  });

  it("a rule without a probability is a BLOCK, and bad input is a tool error", async () => {
    const r = guardrailReceipt({ ...result, rules: [{ ...result.rules[0]!, p_bps: null }, result.rules[1]!] }, "speculative");
    expect(r["decision"]).toBe("BLOCK");
    const bad = (await call("tools/call", { name: "check_pool", arguments: { pool: "nope" } })) as unknown as Rpc;
    expect(bad.result.isError).toBe(true);
    const policy = (await call("tools/call", { name: "check_pool", arguments: { pool: POOL, policy: "yolo" } })) as unknown as Rpc;
    expect(policy.result.isError).toBe(true);
  });
});

describe("check_trade_price and the combined decision", () => {
  it("returns a verifiable price receipt, and a wide gap blocks", async () => {
    const ok = payload(await call("tools/call", { name: "check_trade_price", arguments: { token: MINT, quote_price_usd: 1.01 } }));
    expect(ok.decision).toBe("PASS");
    expect(payload(await call("tools/call", { name: "verify_receipt", arguments: { receipt: ok.receipt } })).verdict).toBe("VERIFIES");
    const wide = payload(await call("tools/call", { name: "check_trade_price", arguments: { token: MINT, quote_price_usd: 1.5, max_gap_bps: 300 } }));
    expect(wide.decision).toBe("BLOCK");
    const bad = (await call("tools/call", { name: "check_trade_price", arguments: { token: "nope", quote_price_usd: 1 } })) as unknown as Rpc;
    expect(bad.result.isError).toBe(true);
  });

  it("check_pool with a quote adds the price check and needs both to pass; it also explains itself", async () => {
    const both = payload(await call("tools/call", { name: "check_pool", arguments: { pool: POOL, policy: "speculative", quote_price_usd: 1.0 } }));
    expect(both.decision).toBe("PASS");
    expect(both.combined_decision).toBe("PASS");
    expect(both.why.decision).toBe("PASS");
    expect(both.why.cleared.length).toBeGreaterThan(0);
    const pricey = payload(await call("tools/call", { name: "check_pool", arguments: { pool: POOL, policy: "speculative", quote_price_usd: 2.0 } }));
    expect(pricey.decision).toBe("PASS");
    expect(pricey.combined_decision).toBe("BLOCK");
    const alone = payload(await call("tools/call", { name: "check_pool", arguments: { pool: POOL } }));
    expect(alone.combined_decision).toBeUndefined();
    expect(alone.why.reasons[0]?.text).toContain("below the Balanced limit of 60%");
  });
});

describe("verify_receipt", () => {
  it("refuses an edited receipt with the reasons", async () => {
    const out = payload(await call("tools/call", { name: "check_pool", arguments: { pool: POOL } }));
    out.receipt.rules[0]!.p_bps = 7000;
    const r = (await call("tools/call", { name: "verify_receipt", arguments: { receipt: out.receipt } })) as unknown as Rpc;
    expect(r.result.isError).toBe(true);
    const v = JSON.parse(r.result.content[0]!.text) as Payload;
    expect(v.verdict).toBe("REFUSED");
    expect(v.failures.join(" ")).toContain("does not recompute");
  });

  it("reports non-JSON text as a tool error", async () => {
    const r = (await call("tools/call", { name: "verify_receipt", arguments: { receipt: "{not json" } })) as unknown as Rpc;
    expect(r.result.isError).toBe(true);
  });
});
