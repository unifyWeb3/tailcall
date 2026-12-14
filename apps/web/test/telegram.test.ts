// The Telegram surface: command parsing, the two replies, the per-chat cooldown, and the webhook's
// auth. The check, the record and the Telegram API are fakes, so the test never touches the network
// or devnet. The receipt printed in a check reply must be the same object format the verifier reads.
import { afterEach, describe, expect, it } from "vitest";
import { receiptHash, type ReceiptCore } from "../src/check.js";
import type { CheckLike } from "../src/mcp.js";
import type { RecordSummary } from "../src/record.js";
import { formatCheck, formatRecord, formatSnapshot, handleUpdate, parseCommand, telegramRoute, type TelegramDeps } from "../src/telegram.js";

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
  features: [
    { name: "price_usd", value: "0.00001234", unit: "USD" },
    { name: "price_change_h1_pct", value: "3.2", unit: "%" },
    { name: "volume_h24_usd", value: "312400", unit: "USD" },
    { name: "reserve_usd", value: "84200", unit: "USD" },
    { name: "holders_count", value: "1204", unit: "count" },
    { name: "top10_holders_pct", value: "18.3", unit: "%" },
    { name: "h1_buys", value: "132", unit: "count" },
    { name: "h1_sells", value: "98", unit: "count" },
    { name: "volume_h1_usd", value: "31200", unit: "USD" },
  ],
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
    expect(text.startsWith("Verdict: BLOCK")).toBe(true);
    expect(text).toContain("LP_HOLD_1H: 54.9% (below 60%)");
    expect(text).toContain("NO_CRASH_1H: 62.4% (clears 60%)");
    expect(text).toContain("Why: LP_HOLD_1H is 54.9%, below the Balanced limit of 60%");
    expect(text).toContain("Security: no block; CoinGecko's honeypot flag is unknown.");
    expect(text).toMatch(/Verify: https:\/\/tailcall\.vercel\.app\/verify\?receipt=[A-Za-z0-9_-]+/);
    expect(text).toContain("Data by CoinGecko");
  });

  it("the verify link carries the receipt itself, not just a short hash", () => {
    const text = formatCheck(POOL, result, "balanced");
    const token = /Verify: https:\/\/tailcall\.vercel\.app\/verify\?receipt=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(token).toBeDefined();
    const receipt = JSON.parse(Buffer.from(token!, "base64url").toString("utf8")) as { pool: string; decision: string };
    expect(receipt.pool).toBe(POOL);
    expect(receipt.decision).toBe("BLOCK");
    expect(text.length).toBeLessThan(4096);
  });

  it("a check starts with a market snapshot from the same CoinGecko fields", () => {
    const text = formatCheck(POOL, result, "balanced");
    expect(text).toContain("Market: $0.00001234, 1h +3.2%, 24h volume $312.4k.");
    expect(text).toContain("Liquidity: $84.2k. Holders: 1,204. Top 10 hold 18.3%.");
    expect(text).toContain("Trades: 132 buys vs 98 sells in the last hour. 1h volume 2.4x the 24h hourly average.");
    expect(text).not.toContain("undefined");
  });

  it("leaves out snapshot lines whose CoinGecko fields are missing", () => {
    const text = formatSnapshot([{ name: "price_usd", value: "0.42", unit: "USD" }]);
    expect(text).toEqual(["Market: $0.42."]);
    expect(formatSnapshot(undefined)).toEqual([]);
  });

  it("a missing pool detail becomes a retry message, not gate jargon", () => {
    const gap = {
      ...result,
      abstain_reason: "universe: pool detail missing or invalid (HTTP 429)",
      rules: [
        { ...result.rules[0]!, p_bps: null, decision: "abstain" },
        { ...result.rules[1]!, p_bps: null, decision: "abstain" },
      ],
    };
    const text = formatCheck(POOL, gap, "balanced");
    expect(text).toContain("CoinGecko did not return this pool's detail on this attempt");
    expect(text).toContain("Send the pool again in a couple of minutes.");
    expect(text).not.toContain("universe");
    expect(text).not.toContain("abstain");
  });

  it("a failed evidence check is a retry message, not a grounding label", () => {
    const grounded = {
      ...result,
      abstain_reason: "grounding: fewer than 1 of 1 analyst runs passed verification, after one retry",
      rules: [
        { ...result.rules[0]!, p_bps: null, decision: "abstain" },
        { ...result.rules[1]!, p_bps: null, decision: "abstain" },
      ],
    };
    const text = formatCheck(POOL, grounded, "balanced");
    expect(text).toContain("The analyst's answer did not pass the evidence check on this attempt");
    expect(text).toContain("Send the pool again in a couple of minutes.");
    expect(text).not.toContain("grounding");
  });

  it("all four checks are called cleared only when the honeypot flag is a clear no", () => {
    const known = { ...result, security: { ...CLEAN, is_honeypot: "no", blocks: [] } };
    expect(formatCheck(POOL, known, "balanced")).toContain("Security: all four checks cleared.");
  });

  it("a security block is described in words, not as a code", () => {
    const blocked = { ...result, security: { ...CLEAN, blocks: ["SECURITY_DATA_MISSING" as const] } };
    const text = formatCheck(POOL, blocked, "balanced");
    expect(text).toContain("Security: blocked because the security data is missing.");
    expect(text).not.toContain("SECURITY_DATA_MISSING");
  });

  it("a rule with no forecast says no forecast, not below the threshold", () => {
    const noForecast = { ...result, rules: [{ ...result.rules[0]!, p_bps: null }, result.rules[1]!] };
    const text = formatCheck(POOL, noForecast, "balanced");
    expect(text).toContain("LP_HOLD_1H: no forecast");
    expect(text).not.toContain("no forecast below");
    expect(text).toContain("Verdict: BLOCK");
    expect(text).toContain(`Pool: ${POOL}`);
    expect(text).not.toContain("—");
  });

  it("the same numbers pass under speculative: the policy changes the verdict, not the forecast", () => {
    const text = formatCheck(POOL, result, "speculative");
    expect(text.startsWith("Verdict: PASS")).toBe(true);
    expect(text).toContain("Policy: Speculative. Both rules must clear 45%.");
    expect(text).toContain("LP_HOLD_1H: 54.9% (clears 45%)");
  });

  it("the record reply lists counts, skill and both rules, and says what a small sample is not", () => {
    const text = formatRecord(RECORD);
    expect(text).toContain("47 sealed, 43 revealed, 28 resolved");
    expect(text).toContain("Right 19, wrong 9. BSS +0.23, mean Brier 0.200.");
    expect(text).toContain("LP_HOLD_1H: 14 resolved, 9 yes, mean 61.2%");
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
    expect(sent[0]!.text).toContain("Checking pool 7xKX…gAsU under the balanced policy.");
    expect(sent[1]!.text).toContain("BLOCK");
    expect(sent[2]!.text).toContain("One check per chat every 2 minutes");
  });

  it("reports a check error instead of a verdict, and asks groups to DM", async () => {
    const { sent, send } = collector();
    await handleUpdate(update(MINT, 301), deps, send);
    expect(sent[0]!.text).toContain("Checking pool 9n4n…eJ9E under the balanced policy.");
    expect(sent[1]!.text).toContain("That is not a Solana pool address.");
    await handleUpdate(update("/help", 302, "group"), deps, send);
    expect(sent[2]!.text).toContain("direct messages");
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
