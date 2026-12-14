// Telegram is a thin human surface over the same check as the page and MCP: send a pool and
// get PASS or BLOCK with the receipt hash, or ask for the sealed record. The webhook answers
// Telegram immediately and the work continues under waitUntil, because a check can take a
// minute and Telegram retries a slow webhook. Without TELEGRAM_BOT_TOKEN and
// TELEGRAM_WEBHOOK_SECRET the route is disabled and the rest of the app is unchanged.
//
// The bot stores no messages and no receipts; the only state is a per-chat cooldown in memory.
// Data provided by CoinGecko (https://www.coingecko.com/en/api/). Forecasts, not advice.
import { waitUntil } from "@vercel/functions";
import type { IncomingMessage, ServerResponse } from "node:http";
import { explain, plainAbstain } from "./explain.js";
import { guardrailReceipt, POLICIES, type CheckLike, type PolicyKey } from "./mcp.js";
import type { RecordSummary } from "./record.js";
import type { SecurityBlock } from "./security.js";

export interface TelegramDeps {
  /** The same rate-limited check the page and MCP use. */
  check(pool: string, ip: string): Promise<{ status: number; body: unknown }>;
  /** The sealed record from devnet; null when the RPC did not answer. */
  record(): Promise<RecordSummary | null>;
}

export interface TelegramUpdate {
  readonly message?: {
    readonly text?: string;
    readonly chat?: { readonly id?: number; readonly type?: string };
    readonly from?: { readonly is_bot?: boolean };
  };
}

export type TelegramCommand =
  | { readonly kind: "check"; readonly pool: string; readonly policy: PolicyKey }
  | { readonly kind: "record" }
  | { readonly kind: "help" };

const POOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const POLICY_KEYS = Object.keys(POLICIES) as PolicyKey[];
const COOLDOWN_MS = 2 * 60_000;
const lastCheck = new Map<string, number>();

/** A bare pool address, /check <pool> [policy], /record, or /help. */
export function parseCommand(text: string): TelegramCommand {
  const trimmed = text.trim();
  const parts = trimmed.split(/\s+/);
  const head = (parts[0] ?? "").toLowerCase().replace(/@[a-z0-9_]+$/i, "");
  const rest = parts.slice(1);
  if (head === "/record" || head === "/stats") return { kind: "record" };
  if (head === "/check" && rest[0] && POOL_RE.test(rest[0])) {
    const policy = rest[1]?.toLowerCase();
    return {
      kind: "check",
      pool: rest[0],
      policy: POLICY_KEYS.includes(policy as PolicyKey) ? (policy as PolicyKey) : "balanced",
    };
  }
  if (POOL_RE.test(trimmed)) return { kind: "check", pool: trimmed, policy: "balanced" };
  return { kind: "help" };
}

const SECURITY_TEXT: Record<SecurityBlock, string> = {
  MINT_AUTHORITY_ACTIVE: "the mint authority is active",
  FREEZE_AUTHORITY_ACTIVE: "the freeze authority is active",
  HONEYPOT_FLAGGED: "CoinGecko flags a honeypot",
  TOP10_HOLDERS_AT_LEAST_50_PCT: "the top 10 hold 50% or more",
  SECURITY_DATA_MISSING: "the security data is missing",
};

const short = (text: string, head = 4, tail = 4): string => `${text.slice(0, head)}…${text.slice(-tail)}`;
const signed = (n: number): string => `${n > 0 ? "+" : ""}${n.toFixed(2)}`;

const compact = (n: number): string => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}b`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}m`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return n.toFixed(0);
};

/** USD for display only: the receipt keeps the exact strings. */
const usd = (n: number): string => `$${compact(n)}`;

/** Small token prices need more places than a dollar amount; never exponent notation. */
const tokenPrice = (n: number): string => {
  if (n >= 1000) return usd(n);
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  const places = Math.min(12, Math.ceil(-Math.log10(n)) + 3);
  const s = n.toFixed(places).replace(/0+$/, "").replace(/\.$/, "");
  return s === "0" ? "<$0.000000000001" : `$${s}`;
};

const change = (n: number): string => {
  const s = n.toFixed(2).replace(/\.?0+$/, "");
  return `${n > 0 ? "+" : ""}${s === "-0" ? "0" : s}%`;
};

/** The evidence table as numbers, for display only; the receipt keeps every exact source string. */
function featureNumbers(features: CheckLike["features"]): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of features ?? []) {
    if (f.value === null) continue;
    const n = Number(f.value);
    if (Number.isFinite(n)) out.set(f.name, n);
  }
  return out;
}

/**
 * The market snapshot from the same CoinGecko fields the forecast used: price, the last hour's change,
 * 24h volume, liquidity, holders and top-10 share, then the last hour's buy and sell trade counts and
 * how its volume compares with the day's pace. Counts are not money flow: many small buys can sit
 * beside a falling price. Context, not a forecast; every line is a CoinGecko field, and any missing
 * field is simply left out.
 */
export function formatSnapshot(features: CheckLike["features"]): string[] {
  const f = featureNumbers(features);
  const lines: string[] = [];
  const price = f.get("price_usd");
  const h1 = f.get("price_change_h1_pct");
  const volume24 = f.get("volume_h24_usd");
  const market: string[] = [];
  if (price !== undefined && price > 0) market.push(tokenPrice(price));
  if (h1 !== undefined) market.push(`1h ${change(h1)}`);
  if (volume24 !== undefined) market.push(`24h volume ${usd(volume24)}`);
  if (market.length > 0) lines.push(`Market: ${market.join(", ")}.`);

  const liquidity = f.get("reserve_usd");
  const holders = f.get("holders_count");
  const top10 = f.get("top10_holders_pct");
  const size: string[] = [];
  if (liquidity !== undefined) size.push(`Liquidity: ${usd(liquidity)}.`);
  if (holders !== undefined) size.push(`Holders: ${holders.toLocaleString("en-US")}.`);
  if (top10 !== undefined) size.push(`Top 10 hold ${top10.toFixed(1)}%.`);
  if (size.length > 0) lines.push(size.join(" "));

  const buys = f.get("h1_buys");
  const sells = f.get("h1_sells");
  const volume1 = f.get("volume_h1_usd");
  const trades = buys !== undefined && sells !== undefined ? `${buys.toLocaleString("en-US")} buys vs ${sells.toLocaleString("en-US")} sells in the last hour.` : null;
  let pace: string | null = null;
  if (volume1 !== undefined && volume24 !== undefined && volume24 > 0) {
    const ratio = volume1 / (volume24 / 24);
    if (Number.isFinite(ratio) && ratio >= 0.05) pace = `1h volume ${ratio.toFixed(1)}x the 24h hourly average.`;
  }
  if (trades !== null && pace !== null) lines.push(`Trades: ${trades} ${pace}`);
  else if (trades !== null) lines.push(`Trades: ${trades}`);
  else if (pace !== null) lines.push(`Volume: ${pace}`);
  return lines;
}

/** The chat reply for one check: verdict, both probabilities, the first reason, the receipt hash. */
export function formatCheck(pool: string, body: CheckLike, policy: PolicyKey): string {
  const receipt = guardrailReceipt(body, policy);
  const why = explain(body, policy);
  const rules = receipt["rules"] as { rule: string; p_pct: number | null; clears_policy: boolean }[];
  const threshold = POLICIES[policy].threshold_pct;
  // A missing CoinGecko pool detail or a failed evidence check is a transient data gap, not a
  // judgment on the pool. Say what happened and what to do, instead of repeating a gate name.
  const abstain = body.abstain_reason ?? "";
  const plain = plainAbstain(abstain);
  const retry =
    abstain.includes("pool detail missing or invalid") ||
    abstain.includes("passed verification") ||
    abstain.includes("analyst returned no valid answer");
  const reason =
    plain !== null && retry
      ? `${plain.charAt(0).toUpperCase()}${plain.slice(1)}, so no forecast was made. Send the pool again in a couple of minutes.`
      : why.reasons[0]?.text ?? why.cleared[0] ?? why.headline;
  const snapshot = formatSnapshot(body.features);
  const honeypotClear = body.security.is_honeypot === "no" || body.security.is_honeypot === "false";
  const security = body.security.blocks.length
    ? `blocked because ${body.security.blocks.map((b) => SECURITY_TEXT[b]).join("; ")}`
    : honeypotClear
      ? "all four checks cleared"
      : "no block; CoinGecko's honeypot flag is unknown";
  // The chat can carry the receipt itself, so the verify link recomputes that exact result instead
  // of asking the reader to find it again. Build the whole message, because Telegram's limit is on
  // the message, and fall back to the plain verifier if the receipt would push it over.
  const verifyUrl = `https://tailcall.vercel.app/verify?receipt=${Buffer.from(JSON.stringify(receipt), "utf8").toString("base64url")}`;
  const message = (verifyLink: string): string =>
    [
      `Verdict: ${receipt["decision"] as string}`,
      `Pool: ${pool}`,
      `Policy: ${POLICIES[policy].name}. Both rules must clear ${threshold}%.`,
      "",
      ...snapshot,
      ...(snapshot.length > 0 ? [""] : []),
      ...rules.map((r) =>
        r.p_pct === null
          ? `${r.rule}: no forecast`
          : `${r.rule}: ${r.p_pct.toFixed(1)}% (${r.clears_policy ? "clears" : "below"} ${threshold}%)`,
      ),
      "",
      `Why: ${reason}`,
      `Security: ${security}.`,
      `Receipt: ${short(receipt["receiptSha256"] as string, 10, 6)}`,
      "",
      `Verify: ${verifyLink}`,
      "Record: https://tailcall.vercel.app/#record",
      "Forecasts, not advice. Data by CoinGecko.",
    ].join("\n");
  const full = message(verifyUrl);
  return full.length <= 4000 ? full : message("https://tailcall.vercel.app/verify");
}

/** The chat reply for /record, from the same live summary the MCP tool returns. */
export function formatRecord(summary: RecordSummary): string {
  const rules = Object.entries(summary.byRule).map(
    ([name, r]) => `${name}: ${r.resolved} resolved, ${r.yes} yes, mean ${r.meanPct === null ? "n/a" : `${r.meanPct}%`}`,
  );
  const bss = summary.skill.bss === null ? "n/a" : signed(summary.skill.bss);
  const brier = summary.skill.meanBrier === null ? "n/a" : summary.skill.meanBrier.toFixed(3);
  return [
    `Tailcall sealed record: ${summary.network === "solana-devnet" ? "Solana devnet" : summary.network}`,
    `${summary.sealed} sealed, ${summary.revealed} revealed, ${summary.resolved} resolved, ${summary.unresolvable} unresolvable, ${summary.pending} pending`,
    `Right ${summary.right}, wrong ${summary.wrong}. BSS ${bss}, mean Brier ${brier}.`,
    "",
    ...rules,
    "",
    `Live: ${summary.recordUrl}`,
    "A small sample is not evidence of an edge. Every call stays listed.",
  ].join("\n");
}

export const HELP = [
  "Tailcall: will this Solana pool hold for the next hour?",
  "",
  "Send a pool address, or /check <pool> [conservative|balanced|speculative].",
  "A check takes up to a minute. The default policy is balanced.",
  "",
  "/record: the sealed record, read from Solana devnet",
  "/help: this message",
  "",
  "One check per chat every 2 minutes. Forecasts, not financial advice. Data by CoinGecko.",
].join("\n");

/** One Telegram message. The webhook has already returned; a send failure is logged, not retried. */
async function sendMessage(token: string, chatId: number, text: string): Promise<void> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) console.error(`telegram sendMessage ${r.status}`);
  } catch {
    /* the webhook already answered 200; there is nothing else to do */
  }
}

/** The work behind one update: help, the record, or one cooldown-limited check. */
export async function handleUpdate(
  update: TelegramUpdate,
  deps: TelegramDeps,
  send: (chatId: number, text: string) => Promise<void>,
): Promise<void> {
  const msg = update.message;
  if (!msg?.text || msg.from?.is_bot) return;
  const chatId = msg.chat?.id;
  if (typeof chatId !== "number") return;
  if (msg.chat?.type !== "private") {
    await send(chatId, "This bot works in direct messages. The sealed record is at https://tailcall.vercel.app/#record.");
    return;
  }
  try {
    const cmd = parseCommand(msg.text);
    if (cmd.kind === "help") {
      await send(chatId, HELP);
      return;
    }
    if (cmd.kind === "record") {
      const record = await deps.record();
      await send(
        chatId,
        record
          ? formatRecord(record)
          : "The devnet RPC did not answer, so the record could not be read. Try https://tailcall.vercel.app/#record.",
      );
      return;
    }
    const now = Date.now();
    for (const [id, at] of lastCheck) if (now - at >= COOLDOWN_MS) lastCheck.delete(id);
    const last = lastCheck.get(String(chatId)) ?? 0;
    if (now - last < COOLDOWN_MS) {
      await send(chatId, "One check per chat every 2 minutes. The sealed record is at https://tailcall.vercel.app/#record.");
      return;
    }
    lastCheck.set(String(chatId), now);
    await send(chatId, `Checking pool ${short(cmd.pool)} under the ${POLICIES[cmd.policy].name.toLowerCase()} policy. This takes up to a minute.`);
    const { status, body } = await deps.check(cmd.pool, `tg:${chatId}`);
    const b = body as Partial<CheckLike> & { error?: string };
    if (b.ok !== true) {
      await send(chatId, `${b.error ?? "The check failed."} (HTTP ${status})`);
      return;
    }
    await send(chatId, formatCheck(cmd.pool, b as CheckLike, cmd.policy));
  } catch {
    await send(chatId, "That check failed. Try again, or use https://tailcall.vercel.app.");
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/** POST /api/telegram: verify Telegram's secret, acknowledge, then work under waitUntil. */
export async function telegramRoute(req: IncomingMessage, res: ServerResponse, deps: TelegramDeps): Promise<void> {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    res.end();
    return;
  }
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  const secret = process.env["TELEGRAM_WEBHOOK_SECRET"];
  if (!token || !secret) return json(res, 503, { ok: false, error: "Telegram is not configured." });
  const got = req.headers["x-telegram-bot-api-secret-token"];
  if (typeof got !== "string" || got !== secret) return json(res, 401, { ok: false, error: "Unauthorized." });

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 32_768) return json(res, 413, { ok: false, error: "Update too large." });
    chunks.push(chunk as Buffer);
  }
  let update: TelegramUpdate;
  try {
    update = JSON.parse(Buffer.concat(chunks).toString("utf8")) as TelegramUpdate;
  } catch {
    return json(res, 400, { ok: false, error: "Bad JSON." });
  }

  const task = handleUpdate(update, deps, (chatId, text) => sendMessage(token, chatId, text));
  // Telegram retries a webhook that does not answer quickly; the check may take a minute.
  try {
    waitUntil(task);
  } catch {
    void task;
  }
  res.statusCode = 200;
  res.end("ok");
}
