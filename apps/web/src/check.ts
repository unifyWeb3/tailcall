// Check a pool: the server route behind the main screen of the web app.
//
// It runs the same pipeline the worker runs (packages/agent runPipeline: evidence, universe gates,
// planner, analyst, verifier, skeptic, calibration) on one pool someone pasted, and returns the
// card. Nothing is sealed and nothing is kept: the evidence lives in a temporary directory under a
// throwaway key and is deleted before the response is sent. The CoinGecko key and the LLM key are
// read from server environment variables only and never reach the browser.
//
// Bundled by scripts/build-web.mjs into apps/web/api/check.mjs (a Vercel Node function).
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deriveSubKeys, sha256Hex, utf8 } from "@tailcall/core";
import { handleRpc, type McpDeps } from "./mcp.js";
import { nudgeTick } from "./nudge.js";
import { telegramRoute } from "./telegram.js";
import { checkTradePrice } from "./trade.js";
import { jupiterQuote, type JupiterQuote } from "./jupiter.js";
import { securityOf, type Security, type SecurityFacts } from "./security.js";
import { explainAll, type Why } from "./explain.js";
import { fetchReference, gapBps, PRICE_ENDPOINT } from "./price.js";
import { readRecord } from "./record.js";
import type { PolicyKey } from "./policy.js";
import { checkPoolList, openRuntime, realClock, refreshKeyStatus, type DataConfig, type Env } from "@tailcall/data";
import {
  b1FromCounts,
  calibrate,
  calibrationKFrom,
  LlmClient,
  parseLlmConfig,
  RULE_NAMES,
  runPipeline,
  scalarAt,
  specOf,
  type Card,
  type EvidenceName,
  type JsonMode,
  type RuleName,
} from "@tailcall/agent";

export { POOL_RE, silentLog } from "./common.js";
import { POOL_RE, silentLog } from "./common.js";

/** The check page's calibration when CALIBRATION_K is unset: the same K the sealed calls use (D85). */
export const CHECK_DEFAULT_K = "0.1";

/** Resolved shadow calls per rule (ledger/shadow-spread.json), baked in at build time. */
export interface BaseRates {
  readonly [rule: string]: { readonly resolved: number; readonly yes: number };
}

export interface MarketCheck {
  readonly pool_price_usd: string;
  readonly reference_price_usd: string;
  /** Gap between the pool's price and CoinGecko's token price, in basis points of the reference. */
  readonly gap_bps: number | null;
  readonly reserve_usd: string | null;
  readonly last_trade_ts: number | null;
  readonly endpoint: string;
  readonly fetched_at: string;
}

export interface CheckEvidence {
  readonly name: string;
  readonly endpoint: string;
  readonly fetched_at: string;
}

export interface CheckFeature {
  readonly name: string;
  readonly value: string | null;
  readonly unit: string;
  readonly evidence: readonly CheckEvidence[];
  readonly formula: string | null;
}

export interface CheckRule {
  readonly rule: RuleName;
  readonly decision: "call" | "no_call" | "not_reached";
  /** Calibrated p of YES, in bps. */
  readonly p_bps: number | null;
  /** The analyst's p before calibration. */
  readonly raw_p_bps: number | null;
  readonly b1_bps: number;
  readonly failures: readonly string[];
  readonly skeptic_veto: boolean | null;
}

export interface CheckResult {
  readonly ok: true;
  readonly pool: string;
  /** Base token mint of the pool, from the pool detail the pipeline already fetched. */
  readonly base_token: string;
  readonly dex: string | null;
  readonly token: { readonly name: string | null; readonly symbol: string | null };
  readonly status: Card["status"];
  readonly abstain_reason: string | null;
  readonly generated_at: string;
  readonly model: string | null;
  readonly calibration_k: string;
  /** SHA-256 of the canonical guardrail-receipt core (receiptCanonical): anyone can recompute it from the copied receipt and check it was not edited. */
  readonly receipt_hash: string;
  /** Token-security facts and the blocks they trigger (security.ts). */
  readonly security: Security;
  /**
   * The pool's own price against CoinGecko's token price (the simple token price endpoint), for context.
   * Informational: it is not part of the receipt and does not change the decision. Null when CoinGecko
   * returned no token price.
   */
  readonly market: MarketCheck | null;
  /** Why each policy passes or blocks this result, with the data behind each reason (explain.ts). */
  readonly why: Record<PolicyKey, Why>;
  readonly rules: readonly CheckRule[];
  readonly features: readonly CheckFeature[];
  readonly narrative: { readonly summary: string; readonly wording: "model" | "template"; readonly claims: readonly { readonly text: string; readonly feature: string; readonly value: string }[] } | null;
  readonly grounding: { readonly first_pass: boolean | null; readonly final: boolean | null };
  readonly attribution: Card["attribution"];
}

export interface CheckError {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
}

const strip = (id: string): string => id.replace(/^solana_/, "");

function endpointOf(name: string): string {
  try {
    return specOf(name as EvidenceName).endpoint;
  } catch {
    return name;
  }
}

function kText(kE4: number): string {
  return (kE4 / 10_000).toFixed(4).replace(/\.?0+$/, "") || "0";
}

/** The part of a guardrail receipt a third party can recompute and hash. Field order is fixed here and mirrored in apps/web/public/verify-core.js. */
export interface ReceiptCore {
  readonly pool: string;
  readonly base_token: string;
  readonly calibration_k: string;
  readonly generated_at: string;
  readonly model: string | null;
  readonly rules: readonly { readonly rule: string; readonly p_bps: number | null; readonly raw_p_bps: number | null; readonly b1_bps: number; readonly decision: string }[];
  /** The four token-security facts the guardrail gates on (security.ts); hashed so they cannot be edited out. */
  readonly security: SecurityFacts;
}

export function receiptCanonical(core: ReceiptCore): string {
  return JSON.stringify({
    v: 2,
    pool: core.pool,
    base_token: core.base_token,
    calibration_k: core.calibration_k,
    generated_at: core.generated_at,
    model: core.model,
    rules: core.rules.map((r) => [r.rule, r.p_bps, r.raw_p_bps, r.b1_bps, r.decision]),
    security: [core.security.mint_authority, core.security.freeze_authority, core.security.is_honeypot, core.security.top10_holders_pct],
  });
}

export function receiptHash(core: ReceiptCore): string {
  return sha256Hex(utf8(receiptCanonical(core)));
}

/**
 * A short, key-free reason from the LLM client's error string. Only the HTTP status and the
 * client's own transport categories are surfaced: provider response text, the API key, the base
 * URL and the request body never reach the page.
 */
export function llmFailureReason(error: string): string {
  const http = /^HTTP (\d{3})\b/.exec(error);
  if (http?.[1] !== undefined) return `language model request failed: HTTP ${http[1]}`;
  if (error === "timeout") return "language model request failed: timeout";
  if (error === "aborted") return "language model request failed: aborted";
  if (error === "response had no message content") return "language model request failed: empty response";
  if (error.startsWith("network")) return "language model request failed: network or parse failure";
  return "language model request failed";
}

/** Shapes the pipeline's card into the response: our own forecast, plus feature values with their sources. */
export function toResult(card: Card, kE4: number, b1: (r: RuleName) => number, baseToken: string, market: MarketCheck | null = null): CheckResult {
  const rules: CheckRule[] = RULE_NAMES.map((rule) => {
    const d = card.rules.find((r) => r.rule === rule);
    const call = card.calls.find((c) => c.rule === rule);
    // A rule without a call still shows the analyst's p, calibrated the same way a sealed p is.
    const raw = call ? call.raw_p_bps : (d?.p_bps ?? null);
    const p = call ? call.p_bps : raw === null ? null : calibrate(raw, b1(rule), kE4);
    return {
      rule,
      decision: d ? d.decision : "not_reached",
      p_bps: p,
      raw_p_bps: raw,
      b1_bps: b1(rule),
      failures: d ? d.failures : [],
      skeptic_veto: d?.skeptic ? d.skeptic.veto : null,
    };
  });
  const security = securityOf(card.features);
  return {
    ok: true,
    pool: card.pool,
    base_token: baseToken,
    dex: card.dex,
    token: card.token_untrusted,
    status: card.status,
    abstain_reason: card.abstain_reason,
    generated_at: card.generated_at,
    model: card.model,
    calibration_k: kText(kE4),
    receipt_hash: receiptHash({ pool: card.pool, base_token: baseToken, calibration_k: kText(kE4), generated_at: card.generated_at, model: card.model, rules, security: { mint_authority: security.mint_authority, freeze_authority: security.freeze_authority, is_honeypot: security.is_honeypot, top10_holders_pct: security.top10_holders_pct } }),
    security,
    market,
    why: explainAll({ rules, security, abstain_reason: card.abstain_reason, calibration_k: kText(kE4) }),
    rules,
    features: card.features.map((f) => ({
      name: f.name,
      value: f.value,
      unit: f.unit,
      evidence: f.evidence.map((e) => ({ name: e.name, endpoint: endpointOf(e.name), fetched_at: e.fetched_at })),
      formula: "formula" in f.source ? f.source.formula : null,
    })),
    narrative: card.narrative ? { summary: card.narrative.summary, wording: card.narrative.wording, claims: card.narrative.claims.map((c) => ({ text: c.text, feature: c.feature, value: c.value })) } : null,
    grounding: { first_pass: card.grounding.first_pass, final: card.grounding.final },
    attribution: card.attribution,
  };
}

export interface CheckDeps {
  readonly env: Env;
  readonly baseRates: BaseRates;
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
}

export async function checkPool(pool: string, deps: CheckDeps): Promise<CheckResult | CheckError> {
  if (!POOL_RE.test(pool)) return { ok: false, status: 400, error: "That is not a Solana pool address." };
  const apiKey = deps.env["COINGECKO_API_KEY"];
  if (apiKey === undefined || apiKey === "") return { ok: false, status: 503, error: "The check is not configured on this deployment (no CoinGecko key)." };
  let kE4: number;
  try {
    kE4 = calibrationKFrom({ CALIBRATION_K: deps.env["CALIBRATION_K"] ?? CHECK_DEFAULT_K });
  } catch {
    return { ok: false, status: 500, error: "CALIBRATION_K is malformed on this deployment." };
  }
  const b1 = (r: RuleName): number => {
    const x = deps.baseRates[r];
    return x ? b1FromCounts(x.resolved, x.yes) : 5000;
  };
  const fetchFn = deps.fetchFn ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const dir = mkdtempSync(join(tmpdir(), "tailcall-check-"));
  const secrets = [apiKey, deps.env["LLM_API_KEY"]].filter((s): s is string => typeof s === "string" && s.length >= 8);
  const ledgerKey = randomBytes(32);
  const cfg: DataConfig = { provider: "key", coingeckoApiKey: apiKey, rpmBudget: 60, ledgerKey, subKeys: deriveSubKeys(ledgerKey), publishEvidenceHashes: false, dataDir: dir, secrets };
  const rt = openRuntime(cfg, silentLog(), { fetchFn });
  try {
    await refreshKeyStatus(rt, deps.signal);
    const detail = await rt.client.get("/onchain/networks/solana/pools/{address}", { address: pool }, deps.signal ? { signal: deps.signal } : {});
    if (detail.status === 404) return { ok: false, status: 404, error: "CoinGecko has no Solana pool at that address." };
    if (detail.status !== 200) return { ok: false, status: 502, error: `CoinGecko answered ${detail.status} for the pool.` };
    let doc: unknown;
    try {
      doc = JSON.parse(new TextDecoder().decode(detail.body));
    } catch {
      return { ok: false, status: 502, error: "CoinGecko's pool answer could not be read." };
    }
    const baseId = scalarAt(doc, "/data/relationships/base_token/data/id");
    const dexId = scalarAt(doc, "/data/relationships/dex/data/id");
    if (baseId === null) return { ok: false, status: 502, error: "CoinGecko's pool answer has no base token." };

    const analystErrors: string[] = [];
    let llm: LlmClient | null = null;
    try {
      const { config, apiKey: llmKey } = parseLlmConfig(deps.env);
      llm = new LlmClient(config, llmKey, (u, i) => fetchFn(u, i), realClock, (x) => {
        if (x.purpose === "analyst" && x.error !== null) analystErrors.push(x.error);
      });
    } catch {
      llm = null; // evidence only: the card shows the features and says no forecast was made
    }
    const r = await runPipeline(
      { pool, baseToken: strip(baseId), dex: dexId, source: "user_check" },
      {
        evidence: { client: rt.client, store: rt.store },
        llm,
        llmMode: (deps.env["LLM_JSON_MODE"] ?? "json_schema") as JsonMode,
        clock: realClock,
        rules: RULE_NAMES,
        mode: "shadow",
        dataLabel: "LIVE COINGECKO DATA",
        calibrationKE4: kE4,
        b1Bps: b1,
        analystRuns: 1,
        headroom: () => rt.credits.headroom(),
        hasOpenCall: () => false,
        lpDexListed: () => null,
        ...(deps.signal ? { signal: deps.signal } : {}),
      },
    );
    let card = r.card;
    const lastAnalystError = analystErrors[analystErrors.length - 1];
    if (lastAnalystError !== undefined && card.abstain_reason?.endsWith("analyst returned no valid answer")) {
      card = { ...card, abstain_reason: `${card.abstain_reason} (${llmFailureReason(lastAnalystError)})` };
    }
    // The same token priced by CoinGecko's simple token price: one cheap extra read for context. A failure
    // here only leaves the cross-check out; it never fails the check.
    let market: MarketCheck | null = null;
    try {
      const poolPrice = card.features.find((f) => f.name === "price_usd")?.value ?? null;
      const ref = await fetchReference(rt.client, strip(baseId), deps.signal);
      if (poolPrice !== null && ref.price_usd !== null) {
        market = { pool_price_usd: poolPrice, reference_price_usd: ref.price_usd, gap_bps: gapBps(poolPrice, ref.price_usd), reserve_usd: ref.reserve_usd, last_trade_ts: ref.last_trade_ts, endpoint: PRICE_ENDPOINT, fetched_at: ref.fetched_at };
      }
    } catch {
      market = null;
    }
    return toResult(card, kE4, b1, strip(baseId), market);
  } finally {
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface SamplePool {
  readonly pool: string;
  readonly dex: string;
  readonly age_minutes: number;
}

/**
 * Up to three pools to try: Solana trending pools (1 h) that are 30 min to 24 h old with at least
 * USD 10,000 in reserve, the same age window and reserve floor the worker's scout uses. Only the
 * address, the DEX id and the age are returned (no token text written by creators).
 */
export async function samplePools(deps: CheckDeps): Promise<SamplePool[] | CheckError> {
  const apiKey = deps.env["COINGECKO_API_KEY"];
  if (apiKey === undefined || apiKey === "") return { ok: false, status: 503, error: "The check is not configured on this deployment (no CoinGecko key)." };
  const dir = mkdtempSync(join(tmpdir(), "tailcall-samples-"));
  const ledgerKey = randomBytes(32);
  const cfg: DataConfig = { provider: "key", coingeckoApiKey: apiKey, rpmBudget: 60, ledgerKey, subKeys: deriveSubKeys(ledgerKey), publishEvidenceHashes: false, dataDir: dir, secrets: [apiKey] };
  const rt = openRuntime(cfg, silentLog(), deps.fetchFn ? { fetchFn: deps.fetchFn } : {});
  try {
    const res = await rt.client.get("/onchain/networks/solana/trending_pools", { duration: "1h", page: "1" }, { headroomExempt: true, ...(deps.signal ? { signal: deps.signal } : {}) });
    const checked = res.status === 200 ? checkPoolList(res.body) : null;
    if (!checked || !checked.ok) return { ok: false, status: 502, error: "CoinGecko's trending list could not be read." };
    const now = Date.now();
    const out: SamplePool[] = [];
    for (const p of checked.value.data) {
      const created = p.attributes.pool_created_at === null ? NaN : Date.parse(p.attributes.pool_created_at);
      const ageMin = Math.floor((now - created) / 60_000);
      const reserve = Number(p.attributes.reserve_in_usd ?? "0");
      if (!Number.isFinite(ageMin) || ageMin < 30 || ageMin > 24 * 60 || !(reserve >= 10_000)) continue;
      if (!POOL_RE.test(p.attributes.address)) continue;
      out.push({ pool: p.attributes.address, dex: p.relationships.dex.data.id.slice(0, 40), age_minutes: ageMin });
      if (out.length === 3) break;
    }
    return out;
  } finally {
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Vercel handler ----------

/** Per-instance guard so one visitor cannot spend the key: 6 checks per IP per 10 minutes, 2 at once. */
const WINDOW_MS = 10 * 60_000;
const PER_IP = 6;
const MAX_CONCURRENT = 2;
const seen = new Map<string, number[]>();
let running = 0;
/** Sample pools are shared by every visitor for 5 minutes (one CoinGecko request per 5 minutes per instance). */
const SAMPLES_TTL_MS = 5 * 60_000;
let samplesCache: { at: number; pools: SamplePool[] } | null = null;

const priceSeen = new Map<string, number[]>();
const PRICE_PER_IP = 30;
/** Price checks are one cheap CoinGecko call with no model, so they get their own, wider window. */
export function allowPrice(ip: string, nowMs: number): boolean {
  const recent = (priceSeen.get(ip) ?? []).filter((t) => nowMs - t < WINDOW_MS);
  if (recent.length >= PRICE_PER_IP) {
    priceSeen.set(ip, recent);
    return false;
  }
  recent.push(nowMs);
  priceSeen.set(ip, recent);
  return true;
}

export function allow(ip: string, nowMs: number): boolean {
  const recent = (seen.get(ip) ?? []).filter((t) => nowMs - t < WINDOW_MS);
  if (recent.length >= PER_IP) {
    seen.set(ip, recent);
    return false;
  }
  recent.push(nowMs);
  seen.set(ip, recent);
  return true;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-data-attribution", "Powered by CoinGecko");
  res.end(JSON.stringify(body));
}


function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  return (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
}

/** One rate-limited price check, shared by GET /api/check?price=1 and the MCP check_trade_price tool. */
export async function guardedPrice(token: string, quote: unknown, maxGap: unknown, ip: string, jupiter = false): Promise<{ status: number; body: unknown }> {
  if (!allowPrice(ip, Date.now())) return { status: 429, body: { ok: false, error: "Too many price checks right now. Try again in a few minutes." } };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), 60_000);
  try {
    let derived: JupiterQuote | null = null;
    let quoted = quote;
    if (jupiter) {
      const j = await jupiterQuote(token, { signal: ctl.signal });
      if (!j.ok) return { status: j.status, body: { ok: false, error: j.error } };
      derived = j.quote;
      quoted = j.quote.quote_price_usd;
    }
    const r = await checkTradePrice(token, quoted, maxGap, { env: process.env as Env, signal: ctl.signal });
    return r.ok ? { status: 200, body: { ok: true, receipt: r.receipt, ...(derived === null ? {} : { quote: derived }) } } : { status: r.status, body: { ok: false, error: r.error } };
  } finally {
    clearTimeout(timer);
  }
}

/** One rate-limited check, shared by GET /api/check and the MCP check_pool tool. */
export async function guardedCheck(pool: string, ip: string, baseRates: BaseRates): Promise<{ status: number; body: unknown }> {
  if (!POOL_RE.test(pool)) return { status: 400, body: { ok: false, error: "That is not a Solana pool address." } };
  if (running >= MAX_CONCURRENT || !allow(ip, Date.now())) return { status: 429, body: { ok: false, error: "Too many checks right now. Try again in a few minutes." } };
  running++;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error("timeout")), 170_000);
  try {
    const r = await checkPool(pool, { env: process.env as Env, baseRates, signal: ctl.signal });
    return { status: r.ok ? 200 : r.status, body: r };
  } catch (e) {
    const name = e instanceof Error ? e.name : "error";
    return { status: name === "AbortError" || ctl.signal.aborted ? 504 : 502, body: { ok: false, error: ctl.signal.aborted ? "The check took too long." : `The check failed (${name}).` } };
  } finally {
    clearTimeout(timer);
    running--;
  }
}

/** A browser-friendly page for GET /mcp, so a judge pasting the URL does not see a blank 405. */
const MCP_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tailcall MCP server</title>
<style>
body{margin:0;background:#faf9f6;color:#161616;font:16px/1.6 ui-sans-serif,system-ui,sans-serif}
main{max-width:720px;margin:0 auto;padding:48px 24px}
h1{font-size:28px;margin:0 0 8px}
p{margin:0 0 16px}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px}
pre{background:#fff;border:1px solid #ddd;border-radius:8px;padding:14px;overflow:auto}
a{color:#0b5fff}
.muted{color:#666;font-size:14px}
</style>
</head>
<body>
<main>
<h1>Tailcall MCP server</h1>
<p>This endpoint speaks the Model Context Protocol over HTTP <strong>POST</strong>. A browser GET cannot call it, so this page explains how to connect.</p>
<p>Tailcall is a one-hour risk check for Solana pools. It is our own MCP server, not the CoinGecko MCP server.</p>
<h2>Tools</h2>
<ul>
<li><code>check_pool</code>: two calibrated probabilities and a PASS or BLOCK with a verifiable receipt.</li>
<li><code>check_trade_price</code>: compares a swap quote, or a live Jupiter route when you set <code>jupiter</code>, with CoinGecko's on-chain token price.</li>
<li><code>verify_receipt</code>: recomputes a receipt with no key and no network.</li>
<li><code>get_record</code>: reads the sealed record from Solana devnet.</li>
</ul>
<h2>Try it</h2>
<pre>curl -s https://tailcall.vercel.app/mcp \\
  -H 'content-type: application/json' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'</pre>
<p>No key, no session. The same API is documented for agents in <a href="/llms.txt">/llms.txt</a>.</p>
<p><a href="/">Open the app</a> · <a href="/verify">Verify a receipt</a> · <a href="/llms.txt">Agent notes</a></p>
<p class="muted">Data provided by CoinGecko. Forecasts, not financial advice.</p>
</main>
</body>
</html>`;

function mcpPage(res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(MCP_PAGE);
}

/** POST /mcp (rewritten to /api/check?mcp=1): Streamable HTTP, JSON responses, no sessions. */
async function mcpRoute(req: IncomingMessage, res: ServerResponse, baseRates: BaseRates): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD") {
    // A browser GET gets the usage page. A client asking for the optional GET event stream is
    // refused explicitly: this server is POST-only, and returning HTML with 200 would look like an
    // empty stream instead of a clear "not supported".
    if (String(req.headers.accept ?? "").includes("text/event-stream")) {
      res.statusCode = 405;
      res.setHeader("allow", "POST");
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "This server does not offer a GET event stream. Use POST." } }));
      return;
    }
    if (req.method === "HEAD") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end();
      return;
    }
    return mcpPage(res);
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    res.end();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 65_536) return send(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large." } });
    chunks.push(c as Buffer);
  }
  let msg: unknown;
  try {
    msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } });
  }
  const deps: McpDeps = {
    check: (pool, ip) => guardedCheck(pool, ip, baseRates),
    price: (token, quote, maxGap, ip, jupiter) => guardedPrice(token, quote, maxGap, ip, jupiter),
    record: () => readRecord(),
  };
  const ip = clientIp(req);
  const out = Array.isArray(msg) ? (await Promise.all(msg.map((m) => handleRpc(m, ip, deps)))).filter((x) => x !== null) : await handleRpc(msg, ip, deps);
  if (out === null || (Array.isArray(out) && out.length === 0)) {
    res.statusCode = 202;
    res.end();
    return;
  }
  send(res, 200, out);
}

export function makeHandler(baseRates: BaseRates) {
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.has("mcp")) return mcpRoute(req, res, baseRates);
    if (url.searchParams.has("telegram")) {
      return telegramRoute(req, res, {
        check: (pool, ip) => guardedCheck(pool, ip, baseRates),
        record: () => readRecord(),
      });
    }
    if (url.searchParams.has("tick")) return send(res, 200, await nudgeTick(process.env));
    if (url.searchParams.has("price") && req.method === "GET") {
      const r = await guardedPrice(
        url.searchParams.get("token") ?? "",
        url.searchParams.get("quote_price_usd"),
        url.searchParams.get("max_gap_bps"),
        clientIp(req),
        url.searchParams.has("jupiter"),
      );
      return send(res, r.status, r.body);
    }
    if (req.method !== "GET") return send(res, 405, { ok: false, error: "GET only." });
    if (url.searchParams.has("samples")) {
      if (samplesCache && Date.now() - samplesCache.at < SAMPLES_TTL_MS) return send(res, 200, { ok: true, pools: samplesCache.pools });
      try {
        const s = await samplePools({ env: process.env as Env, baseRates });
        if (!Array.isArray(s)) return send(res, s.status, s);
        samplesCache = { at: Date.now(), pools: s };
        return send(res, 200, { ok: true, pools: s });
      } catch {
        return send(res, 502, { ok: false, error: "Sample pools are unavailable right now." });
      }
    }
    const pool = (url.searchParams.get("pool") ?? "").trim();
    const r = await guardedCheck(pool, clientIp(req), baseRates);
    send(res, r.status, r.body);
  };
}
