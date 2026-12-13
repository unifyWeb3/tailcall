// Tailcall as an MCP server (Streamable HTTP, stateless, JSON responses): any MCP client can call
// the pool check and verify a receipt. Two tools:
//   check_pool      the same check as GET /api/check, under a risk policy, returning the guardrail
//                   receipt the page copies ("Copy guardrail JSON")
//   verify_receipt  scripts/verify-receipt.mjs: recomputes calibrated p, the decision and the hash
// This wraps Tailcall's own API; it is not the CoinGecko MCP server. The check shares the page's
// rate limits. Data provided by CoinGecko (https://www.coingecko.com/en/api/).
import { verifyReceipt } from "../../../scripts/verify-receipt.mjs";
import type { Security } from "./security.js";

export const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";
const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const POLICIES = {
  conservative: { name: "Conservative", threshold_pct: 75 },
  balanced: { name: "Balanced", threshold_pct: 60 },
  speculative: { name: "Speculative", threshold_pct: 45 },
} as const;
export type PolicyKey = keyof typeof POLICIES;

export interface McpDeps {
  /** One rate-limited check: the same path as GET /api/check. */
  check(pool: string, ip: string): Promise<{ status: number; body: unknown }>;
}

interface RuleLike {
  readonly rule: string;
  readonly decision: string;
  readonly p_bps: number | null;
  readonly raw_p_bps: number | null;
  readonly b1_bps: number;
  readonly failures: readonly string[];
}
interface CheckLike {
  readonly ok: true;
  readonly pool: string;
  readonly base_token: string;
  readonly model: string | null;
  readonly generated_at: string;
  readonly calibration_k: string;
  readonly receipt_hash: string;
  readonly security: Security;
  readonly rules: readonly RuleLike[];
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
      },
      required: ["pool"],
    },
  },
  {
    name: "verify_receipt",
    description:
      "Verify a Tailcall guardrail receipt offline: recomputes each calibrated probability from raw p, B1 and K, the PASS or BLOCK decision, and the receipt SHA-256. Returns VERIFIES or REFUSED with every reason found. A receipt older than two hours still verifies but carries a staleness warning.",
    inputSchema: {
      type: "object",
      properties: { receipt: { type: ["object", "string"], description: "The receipt object, or its JSON text." } },
      required: ["receipt"],
    },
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
    return text(
      JSON.stringify(
        {
          decision: receipt["decision"],
          policy: receipt["policy"],
          receipt,
          note: "PASS or BLOCK is a policy result on two forecasts, not advice. Verify the receipt with verify_receipt. Data provided by CoinGecko; on-chain data by GeckoTerminal.",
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
    const { failures, warnings } = verifyReceipt(receipt);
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
      instructions: "Tailcall checks whether a Solana pool will hold for the next hour. Call check_pool, then verify_receipt on the receipt it returns. Forecasts only, not financial advice.",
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
