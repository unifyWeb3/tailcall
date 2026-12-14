// Tailcall as an MCP server (Streamable HTTP, stateless, JSON responses): any MCP client can call
// the pool check, verify a receipt and read the sealed record. Four tools:
//   check_pool         the same check as GET /api/check, under a risk policy, returning the guardrail
//                      receipt the page copies ("Copy guardrail JSON") and why it passed or blocked;
//                      with quote_price_usd it also runs the trade price check
//   check_trade_price  a swap quote against CoinGecko's token price: PASS or BLOCK, hashed receipt
//   verify_receipt     apps/web/public/verify-core.js: recomputes calibrated p, the decision and the hash
//                      of either kind of receipt
//   get_record         the sealed record, read from Solana devnet: counts, per-rule results and Brier skill
// This wraps Tailcall's own API; it is not the CoinGecko MCP server. The check shares the page's
// rate limits. Data provided by CoinGecko (https://www.coingecko.com/en/api/).
import { sha256Hex, utf8 } from "@tailcall/core";
import { verifyReceipt } from "../public/verify-core.js";
import type { Security } from "./security.js";

export const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";
const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];

import { explain } from "./explain.js";
import { POLICIES, type PolicyKey } from "./policy.js";
import type { RecordSummary } from "./record.js";
export { POLICIES, type PolicyKey };

export interface McpDeps {
  /** One rate-limited check: the same path as GET /api/check. */
  check(pool: string, ip: string): Promise<{ status: number; body: unknown }>;
  /** One rate-limited price check: the same path as GET /api/check?price=1. */
  price(token: string, quote: unknown, maxGapBps: unknown, ip: string, jupiter?: boolean): Promise<{ status: number; body: unknown }>;
  /** The sealed record from devnet; null when the RPC did not answer. */
  record(): Promise<RecordSummary | null>;
}

export interface RuleLike {
  readonly rule: string;
  readonly decision: string;
  readonly p_bps: number | null;
  readonly raw_p_bps: number | null;
  readonly b1_bps: number;
  readonly failures: readonly string[];
}
export interface FeatureLike {
  readonly name: string;
  readonly value: string | null;
  readonly unit: string;
}
export interface CheckLike {
  readonly ok: true;
  readonly pool: string;
  readonly base_token: string;
  readonly model: string | null;
  readonly generated_at: string;
  readonly calibration_k: string;
  readonly abstain_reason?: string | null;
  readonly receipt_hash: string;
  readonly security: Security;
  readonly rules: readonly RuleLike[];
  /** The evidence table the check already returns; the Telegram reply turns it into a short market snapshot. */
  readonly features?: readonly FeatureLike[];
}

/** Same receipt as `guardrailReceipt` in apps/web/public/app.js, so `verify_receipt` accepts it. */
export function guardrailReceipt(r: CheckLike, policy: PolicyKey): Record<string, unknown> {
  const p = POLICIES[policy];
  const clears = (x: RuleLike): boolean => x.p_bps !== null && x.p_bps / 100 >= p.threshold_pct;
  const scored = r.rules.some((x) => x.p_bps !== null);
  const pass = scored && r.rules.every((x) => clears(x) && x.decision === "call") && r.security.blocks.length === 0;
  return {
    pool: r.pool,
    policy: { name: p.name, threshold_pct: p.threshold_pct },
    decision: pass ? "PASS" : "BLOCK",
    rules: r.rules.map((x) => ({
      rule: x.rule,
      p_pct: x.p_bps === null ? null : Number((x.p_bps / 100).toFixed(1)),
      threshold_pct: p.threshold_pct,
      clears_policy: clears(x),
      gates: x.decision,
      failures: x.failures,
      p_bps: x.p_bps,
      raw_p_bps: x.raw_p_bps,
      b1_bps: x.b1_bps,
    })),
    calibrationK: Number(r.calibration_k),
    checkedAt: r.generated_at,
    programId: PROGRAM_ID,
    baseToken: r.base_token,
    model: r.model,
    security: { mint_authority: r.security.mint_authority, freeze_authority: r.security.freeze_authority, is_honeypot: r.security.is_honeypot, top10_holders_pct: r.security.top10_holders_pct, blocks: r.security.blocks },
    receiptSha256: r.receipt_hash,
  };
}

const TOOLS = [
  {
    name: "check_pool",
    description:
      "One-hour risk check for a Solana DEX pool, read through the CoinGecko on-chain API. Returns two calibrated probabilities (LP_HOLD_1H: LPs remove less than USD 5,000 in the next hour; NO_CRASH_1H: the lowest price stays at or above half of the last close) and a PASS or BLOCK under the chosen risk policy, as a guardrail receipt that verify_receipt can check. The token must also clear four security checks (mint and freeze authority revoked, no honeypot flag, top 10 holders under 50%) or the result is a BLOCK whatever the probabilities. Takes up to about a minute. Forecasts only, not financial advice. Data provided by CoinGecko.",
    inputSchema: {
      type: "object",
      properties: {
        pool: { type: "string", description: "Solana pool address (base58)." },
        policy: { type: "string", enum: Object.keys(POLICIES), description: "Risk policy: conservative 75%, balanced 60% (default), speculative 45%. Both rules must clear it." },
        quote_price_usd: { type: "number", description: "Optional. The USD price per one token your swap quote implies. When given, the token's price is also checked against CoinGecko's and combined_decision needs both to pass." },
        max_gap_bps: { type: "integer", description: "With quote_price_usd: the widest quote-to-market gap allowed, in basis points (10 to 2000, default 300 = 3%)." },
      },
      required: ["pool"],
    },
  },
  {
    name: "check_trade_price",
    description:
      "Price check for an agent trade: compares the price a swap quote implies with CoinGecko's on-chain token price (/onchain/simple/networks/solana/token_price) and returns PASS or BLOCK in a hashed receipt that verify_receipt can check. Pass quote_price_usd, or set jupiter:true and Tailcall derives the price from a live Jupiter Swap V2 route (1 USDC in, or 1 token out when there is no buy route). BLOCKs when the gap is wider than max_gap_bps, when CoinGecko reports a last trade for the token more than 15 minutes old, or when CoinGecko has no price. One CoinGecko call, no forecast, fast. Data provided by CoinGecko; Jupiter provides the optional quote. Not financial advice.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Solana token mint address (the token being bought or sold)." },
        quote_price_usd: { type: "number", description: "USD price per one token implied by the swap quote (for example USD value in divided by tokens out). Omit when jupiter is true." },
        jupiter: { type: "boolean", description: "When true, Tailcall asks Jupiter for a live USDC route and derives quote_price_usd from it. Keyless and rate-limited; do not send quote_price_usd at the same time." },
        max_gap_bps: { type: "integer", description: "Widest quote-to-market gap allowed, in basis points (10 to 2000, default 300 = 3%)." },
      },
      required: ["token"],
    },
  },
  {
    name: "verify_receipt",
    description:
      "Verify a Tailcall receipt offline, either kind. A pool guardrail receipt (from check_pool): recomputes each calibrated probability from raw p, B1 and K, the token-security blocks, the PASS or BLOCK decision and the SHA-256. A price receipt (from check_trade_price): recomputes the quote-to-market gap, the blocks, the decision and the SHA-256. Returns VERIFIES or REFUSED with every reason found; an old receipt still verifies but carries a staleness warning.",
    inputSchema: {
      type: "object",
      properties: { receipt: { type: ["object", "string"], description: "The receipt object, or its JSON text." } },
      required: ["receipt"],
    },
  },
  {
    name: "get_record",
    description:
      "Read Tailcall's sealed record from Solana devnet: how many calls were sealed before their hour, how many are revealed, resolved, unresolvable or pending, the per-rule results, and the Brier skill score against the base rate. Use it to judge the forecaster before trusting check_pool. Read-only: it does not place, change or verify anything. A handful of resolved calls is not evidence of an edge.",
    inputSchema: { type: "object", properties: {} },
  },
];

type Json = Record<string, unknown>;
const rpcError = (id: unknown, code: number, message: string): Json => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id: unknown, result: unknown): Json => ({ jsonrpc: "2.0", id, result });
const text = (t: string, isError = false): Json => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function callTool(name: string, args: Json, ip: string, deps: McpDeps): Promise<Json> {
  if (name === "check_pool") {
    const pool = typeof args["pool"] === "string" ? args["pool"].trim() : "";
    const policy = (typeof args["policy"] === "string" ? args["policy"] : "balanced") as string;
    if (!(policy in POLICIES)) return text(`Unknown policy "${policy}". Use conservative, balanced or speculative.`, true);
    const { status, body } = await deps.check(pool, ip);
    const b = body as Partial<CheckLike> & { error?: string };
    if (b.ok !== true) return text(`${b.error ?? "The check failed."} (HTTP ${status})`, true);
    const receipt = guardrailReceipt(b as CheckLike, policy as PolicyKey);
    const why = explain(b as CheckLike, policy as PolicyKey);
    let tradePrice: unknown;
    let combined: unknown;
    if (args["quote_price_usd"] !== undefined) {
      const token = (b as CheckLike).base_token;
      const priced = await deps.price(token, args["quote_price_usd"], args["max_gap_bps"], ip);
      const pb = priced.body as { ok?: boolean; receipt?: { decision?: string }; error?: string };
      if (pb.ok !== true) return text(`The forecast ran, but the trade price check failed: ${pb.error ?? "unknown error"} (HTTP ${priced.status}). No combined decision.`, true);
      tradePrice = pb.receipt;
      combined = receipt["decision"] === "PASS" && pb.receipt?.decision === "PASS" ? "PASS" : "BLOCK";
    }
    return text(
      JSON.stringify(
        {
          decision: receipt["decision"],
          policy: receipt["policy"],
          why,
          receipt,
          ...(tradePrice !== undefined ? { trade_price: tradePrice, combined_decision: combined } : {}),
          note: "PASS or BLOCK is a policy result on two forecasts, not advice. Verify the receipt with verify_receipt. Data provided by CoinGecko; on-chain data by GeckoTerminal.",
        },
        null,
        2,
      ),
    );
  }
  if (name === "check_trade_price") {
    const token = typeof args["token"] === "string" ? args["token"].trim() : "";
    const jupiter = args["jupiter"] === true;
    if (!jupiter && args["quote_price_usd"] === undefined) {
      return text("Give quote_price_usd, or set jupiter:true and Tailcall will derive it from a live Jupiter route.", true);
    }
    const { status, body } = await deps.price(token, jupiter ? undefined : args["quote_price_usd"], args["max_gap_bps"], ip, jupiter);
    const b = body as { ok?: boolean; receipt?: unknown; quote?: unknown; error?: string };
    if (b.ok !== true) return text(`${b.error ?? "The price check failed."} (HTTP ${status})`, true);
    return text(
      JSON.stringify(
        {
          decision: (b.receipt as { decision: string }).decision,
          quote: b.quote ?? null,
          receipt: b.receipt,
          note: "A price check, not advice. Prices move: check again right before trading. The optional quote is a live Jupiter route; the reference price is CoinGecko's. Verify with verify_receipt.",
        },
        null,
        2,
      ),
    );
  }
  if (name === "get_record") {
    const record = await deps.record();
    if (record === null) {
      return text("The devnet RPC did not answer, so the live record could not be read. The page reads the same accounts in your browser: https://tailcall.vercel.app/#record", true);
    }
    return text(
      JSON.stringify(
        {
          ...record,
          note: "This is the sealed production record, not the calibration sample. A small resolved sample is not evidence of an edge. Every call stays listed, hit or miss. The record page recomputes these numbers in the browser.",
        },
        null,
        2,
      ),
    );
  }
  if (name === "verify_receipt") {
    let receipt: unknown = args["receipt"];
    if (typeof receipt === "string") {
      try {
        receipt = JSON.parse(receipt);
      } catch {
        return text("The receipt is not valid JSON.", true);
      }
    }
    const { failures, warnings } = await verifyReceipt(receipt, (text) => sha256Hex(utf8(text)));
    return text(JSON.stringify({ verdict: failures.length ? "REFUSED" : "VERIFIES", failures, warnings }, null, 2), failures.length > 0);
  }
  return text(`Unknown tool "${name}".`, true);
}

/** One JSON-RPC message in, one response out; null for notifications (HTTP 202). */
export async function handleRpc(msg: unknown, ip: string, deps: McpDeps): Promise<Json | null> {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return rpcError(null, -32600, "Invalid request.");
  const m = msg as Json;
  const id = m["id"];
  const method = m["method"];
  if (m["jsonrpc"] !== "2.0" || typeof method !== "string") return rpcError(id, -32600, "Invalid request.");
  if (id === undefined) return null; // notification (for example notifications/initialized)
  if (method === "initialize") {
    const asked = (m["params"] as Json | undefined)?.["protocolVersion"];
    const version = typeof asked === "string" && SUPPORTED.includes(asked) ? asked : (SUPPORTED[0] as string);
    return rpcResult(id, {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: "tailcall", version: "1.0.0" },
      instructions: "Tailcall checks whether a Solana pool will hold for the next hour. Call check_pool, verify_receipt on the receipt it returns, and get_record to see the sealed record before trusting the forecast. Forecasts only, not financial advice.",
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: TOOLS });
  if (method === "tools/call") {
    const p = (m["params"] ?? {}) as Json;
    if (typeof p["name"] !== "string") return rpcError(id, -32602, "tools/call needs a tool name.");
    try {
      const args = p["arguments"] !== null && typeof p["arguments"] === "object" ? (p["arguments"] as Json) : {};
      return rpcResult(id, await callTool(p["name"], args, ip, deps));
    } catch (e) {
      return rpcResult(id, text(`Tool failed (${e instanceof Error ? e.name : "error"}).`, true));
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}
