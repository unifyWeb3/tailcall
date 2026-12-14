// The Telegram surface: command parsing, the two replies, the per-chat cooldown, and the webhook's
// auth. The check, the record and the Telegram API are fakes, so the test never touches the network
// or devnet. The receipt printed in a check reply must be the same object format the verifier reads.
import { afterEach, describe, expect, it } from "vitest";
import { receiptHash, type ReceiptCore } from "../src/check.js";
import type { CheckLike } from "../src/mcp.js";
import type { RecordSummary } from "../src/record.js";
import { formatCheck, formatRecord, handleUpdate, parseCommand, telegramRoute, type TelegramDeps } from "../src/telegram.js";

const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E";
const CLEAN = { mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", top10_holders_pct: "22.4944" };
const core: ReceiptCore = {
  pool: POOL,
  base_token: MINT,
  calibration_k: "0.1",
  generated_at: "2026-12-14T02:34:29.410Z",
  model: "test-model",
  rules: [
    { rule: "LP_HOLD_1H", p_bps: 5490, raw_p_bps: 9900, b1_bps: 5000, decision: "call" },
    { rule: "NO_CRASH_1H", p_bps: 6240, raw_p_bps: 9900, b1_bps: 5833, decision: "call" },
  ],
  security: CLEAN,
};
const result: CheckLike = {
  ok: true,
  pool: POOL,
  base_token: MINT,
  model: "test-model",
  generated_at: core.generated_at,
  calibration_k: "0.1",
  receipt_hash: receiptHash(core),
  security: { ...CLEAN, blocks: [] },
  rules: core.rules.map((r) => ({ ...r, failures: [] as string[] })),
};
const RECORD: RecordSummary = {
  network: "solana-devnet",
  programId: "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB",
  upgradeAuthorityRevoked: true,
  sealed: 47,
  revealed: 43,
  resolved: 28,
  unresolvable: 13,
  pending: 6,
  right: 19,
  wrong: 9,
  skill: { resolved: 28, meanBrier: 0.2, bss: 0.23 },
  byRule: {
    LP_HOLD_1H: { resolved: 14, yes: 9, meanPct: 61.2 },
    NO_CRASH_1H: { resolved: 14, yes: 10, meanPct: 58.4 },
  },
  agent: { authority: "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD", pda: "13KPawKnBGXUNaCx15dvPeod3ZFavewmbN46uWgck4C7" },
  asOf: "2026-12-14T02:34:40.006Z",
  recordUrl: "https://tailcall.vercel.app/#record",
};
const deps: TelegramDeps = {
  check: async (pool) => (pool === POOL ? { status: 200, body: result } : { status: 400, body: { ok: false, error: "That is not a Solana pool address." } }),
  record: async () => RECORD,
};
const update = (text: string, chatId: number, type = "private") => ({ message: { text, chat: { id: chatId, type }, from: { is_bot: false } } });
const collector = () => {
  const sent: { chatId: number; text: string }[] = [];
  const send = async (chatId: number, text: string) => {
    sent.push({ chatId, text });
  };
  return { sent, send };
};

const saved = { token: process.env["TELEGRAM_BOT_TOKEN"], secret: process.env["TELEGRAM_WEBHOOK_SECRET"] };
afterEach(() => {
  if (saved.token === undefined) delete process.env["TELEGRAM_BOT_TOKEN"];
  else process.env["TELEGRAM_BOT_TOKEN"] = saved.token;
  if (saved.secret === undefined) delete process.env["TELEGRAM_WEBHOOK_SECRET"];
  else process.env["TELEGRAM_WEBHOOK_SECRET"] = saved.secret;
});

describe("parseCommand", () => {
  it("accepts a bare pool, /check with a policy, /record and /help", () => {
    expect(parseCommand(POOL)).toEqual({ kind: "check", pool: POOL, policy: "balanced" });
    expect(parseCommand(`/check ${POOL} speculative`)).toEqual({ kind: "check", pool: POOL, policy: "speculative" });
    expect(parseCommand(`/check@tailcall_bot ${POOL}`)).toEqual({ kind: "check", pool: POOL, policy: "balanced" });
    expect(parseCommand("/record")).toEqual({ kind: "record" });
    expect(parseCommand("hello")).toEqual({ kind: "help" });
  });

  it("refuses a bad address instead of treating it as a pool", () => {
    expect(parseCommand("/check not-a-pool")).toEqual({ kind: "help" });
    expect(parseCommand("/check")).toEqual({ kind: "help" });
    expect(parseCommand(`${POOL} extra`)).toEqual({ kind: "help" });
  });
});

describe("replies", () => {
  it("a Balanced check prints both rules, the block reason and the receipt hash", () => {
    const text = formatCheck(POOL, result, "balanced");
    expect(text.startsWith("BLOCK")).toBe(true);
    expect(text).toContain("LP_HOLD_1H: 54.9% below 60%");
    expect(text).toContain("NO_CRASH_1H: 62.4% clears 60%");
    expect(text).toContain("Why: LP_HOLD_1H is 54.9%, below the Balanced limit of 60%");
    expect(text).toContain("Verify: https://tailcall.vercel.app/verify");
    expect(text).toContain("Data by CoinGecko");
  });

  it("the same numbers pass under speculative: the policy changes the verdict, not the forecast", () => {
    const text = formatCheck(POOL, result, "speculative");
    expect(text.startsWith("PASS")).toBe(true);
    expect(text).toContain("Speculative policy");
    expect(text).toContain("LP_HOLD_1H: 54.9% clears 45%");
  });

  it("the record reply lists counts, skill and both rules, and says what a small sample is not", () => {
    const text = formatRecord(RECORD);
    expect(text).toContain("47 sealed · 43 revealed · 28 resolved");
    expect(text).toContain("Right 19 · wrong 9 · BSS +0.23 · mean Brier 0.200");
    expect(text).toContain("LP_HOLD_1H: 14 resolved · 9 yes · mean 61.2%");
    expect(text).toContain("A small sample is not evidence of an edge.");
  });
});

describe("handleUpdate", () => {
  it("answers /help and /record", async () => {
    const { sent, send } = collector();
    await handleUpdate(update("/help", 101), deps, send);
    await handleUpdate(update("/record", 102), deps, send);
    expect(sent[0]!.text).toContain("Send a pool address");
    expect(sent[1]!.text).toContain("Tailcall sealed record");
  });

  it("runs one check per chat, then enforces a two-minute cooldown", async () => {
    let checks = 0;
    const counting: TelegramDeps = { ...deps, check: async (pool, ip) => (checks++, deps.check(pool, ip)) };
    const { sent, send } = collector();
    await handleUpdate(update(POOL, 201), counting, send);
    await handleUpdate(update(POOL, 201), counting, send);
    expect(checks).toBe(1);
    expect(sent[0]!.text).toContain("Checking 7xKX…gAsU");
    expect(sent[1]!.text).toContain("BLOCK");
    expect(sent[2]!.text).toContain("One check per chat every 2 minutes");
  });

  it("reports a check error instead of a verdict, and asks groups to DM", async () => {
    const { sent, send } = collector();
    await handleUpdate(update(MINT, 301), deps, send);
    expect(sent[0]!.text).toContain("Checking 9n4n…eJ9E");
    expect(sent[1]!.text).toContain("That is not a Solana pool address.");
    await handleUpdate(update("/help", 302, "group"), deps, send);
    expect(sent[2]!.text).toContain("DM the bot");
  });
});

describe("telegramRoute", () => {
  it("is POST-only and disabled without the token and secret", async () => {
    delete process.env["TELEGRAM_BOT_TOKEN"];
    delete process.env["TELEGRAM_WEBHOOK_SECRET"];
    const res = { status: 0, headers: {} as Record<string, string>, body: "" };
    const mk = () => ({ set statusCode(v: number) { res.status = v; }, setHeader(k: string, v: string) { res.headers[k.toLowerCase()] = v; }, end(b?: string) { res.body = b ?? ""; } });
    const req = (method: string) => ({ method, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from("{}"); } });
    await telegramRoute(req("GET") as never, mk() as never, deps);
    expect(res.status).toBe(405);
    expect(res.headers["allow"]).toBe("POST");
    await telegramRoute(req("POST") as never, mk() as never, deps);
    expect(res.status).toBe(503);
    process.env["TELEGRAM_BOT_TOKEN"] = "123:abc";
    process.env["TELEGRAM_WEBHOOK_SECRET"] = "right";
    const wrong = { method: "POST", headers: { "x-telegram-bot-api-secret-token": "wrong" }, async *[Symbol.asyncIterator]() { yield Buffer.from("{}"); } };
    await telegramRoute(wrong as never, mk() as never, deps);
    expect(res.status).toBe(401);
  });

  it("accepts a signed /help update, answers 200 and sends the help text", async () => {
    process.env["TELEGRAM_BOT_TOKEN"] = "123:abc";
    process.env["TELEGRAM_WEBHOOK_SECRET"] = "right";
    const orig = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent.push(String(init?.body ?? ""));
      return new Response("{}");
    }) as typeof fetch;
    try {
      const body = JSON.stringify(update("/help", 401));
      const req = { method: "POST", headers: { "x-telegram-bot-api-secret-token": "right" }, async *[Symbol.asyncIterator]() { yield Buffer.from(body); } };
      const res = { status: 0, body: "", set statusCode(v: number) { res.status = v; }, setHeader() {}, end(b?: string) { res.body = b ?? ""; } };
      await telegramRoute(req as never, res as never, deps);
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
      for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(sent[0]).toContain("Send a pool address");
    } finally {
      globalThis.fetch = orig;
    }
  });
});
