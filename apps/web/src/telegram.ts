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
import { explain } from "./explain.js";
import { guardrailReceipt, POLICIES, type CheckLike, type PolicyKey } from "./mcp.js";
import type { RecordSummary } from "./record.js";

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

const short = (text: string, head = 4, tail = 4): string => `${text.slice(0, head)}…${text.slice(-tail)}`;
const signed = (n: number): string => `${n > 0 ? "+" : ""}${n.toFixed(2)}`;

/** The chat reply for one check: verdict, both probabilities, the first reason, the receipt hash. */
export function formatCheck(pool: string, body: CheckLike, policy: PolicyKey): string {
  const receipt = guardrailReceipt(body, policy);
  const why = explain(body, policy);
  const rules = receipt["rules"] as { rule: string; p_pct: number | null; clears_policy: boolean }[];
  const threshold = POLICIES[policy].threshold_pct;
  const reason = why.reasons[0]?.text ?? why.cleared[0] ?? why.headline;
  return [
    `${receipt["decision"] as string} — ${short(pool)}`,
    `${POLICIES[policy].name} policy · both rules must clear ${threshold}%`,
    "",
    ...rules.map((r) => `${r.rule}: ${r.p_pct === null ? "no call" : `${r.p_pct.toFixed(1)}%`} ${r.clears_policy ? "clears" : "below"} ${threshold}%`),
    "",
    `Why: ${reason}`,
    `Security: ${body.security.blocks.length ? body.security.blocks.join(", ") : "four checks cleared"}`,
    `Receipt: ${short(receipt["receiptSha256"] as string, 10, 6)}`,
    "",
    "Verify: https://tailcall.vercel.app/verify",
    "Record: https://tailcall.vercel.app/#record",
    "Forecasts, not advice. Data by CoinGecko.",
  ].join("\n");
}

/** The chat reply for /record, from the same live summary the MCP tool returns. */
export function formatRecord(summary: RecordSummary): string {
  const rules = Object.entries(summary.byRule).map(
    ([name, r]) => `${name}: ${r.resolved} resolved · ${r.yes} yes · mean ${r.meanPct === null ? "n/a" : `${r.meanPct}%`}`,
  );
  const bss = summary.skill.bss === null ? "n/a" : signed(summary.skill.bss);
  const brier = summary.skill.meanBrier === null ? "n/a" : summary.skill.meanBrier.toFixed(3);
  return [
    `Tailcall sealed record · ${summary.network}`,
    `${summary.sealed} sealed · ${summary.revealed} revealed · ${summary.resolved} resolved · ${summary.unresolvable} unresolvable · ${summary.pending} pending`,
    `Right ${summary.right} · wrong ${summary.wrong} · BSS ${bss} · mean Brier ${brier}`,
    "",
    ...rules,
    "",
    `Live: ${summary.recordUrl}`,
    "A small sample is not evidence of an edge. Every call stays listed.",
  ].join("\n");
}

export const HELP = [
  "Tailcall — will this Solana pool hold for the next hour?",
  "",
  "Send a pool address, or /check <pool> [conservative|balanced|speculative].",
  "A check takes up to a minute; the default policy is balanced.",
  "/record — the sealed record, read from Solana devnet",
  "/help — this message",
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
    await send(chatId, "DM the bot to run a check. The sealed record is at https://tailcall.vercel.app/#record.");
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
    const last = lastCheck.get(String(chatId)) ?? 0;
    if (now - last < COOLDOWN_MS) {
      await send(chatId, "One check per chat every 2 minutes. The sealed record is at https://tailcall.vercel.app/#record.");
      return;
    }
    lastCheck.set(String(chatId), now);
    await send(chatId, `Checking ${short(cmd.pool)} under ${POLICIES[cmd.policy].name.toLowerCase()}… this takes up to a minute.`);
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
