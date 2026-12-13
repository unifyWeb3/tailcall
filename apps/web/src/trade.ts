// The trade price check as a request: one CoinGecko call (token price) and a hashed receipt. No model
// and no forecast, so it is cheap and fast enough to sit in front of every swap an agent makes.
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveSubKeys } from "@tailcall/core";
import { openRuntime, realClock, refreshKeyStatus, type DataConfig, type Env } from "@tailcall/data";
import { buildPriceReceipt, fetchReference, parsePriceInput, type PriceReceipt } from "./price.js";
import { POOL_RE, silentLog } from "./common.js";

export interface TradeDeps {
  readonly env: Env;
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export type TradeResult = { readonly ok: true; readonly receipt: PriceReceipt } | { readonly ok: false; readonly status: number; readonly error: string };

export async function checkTradePrice(token: string, quote: unknown, maxGap: unknown, deps: TradeDeps): Promise<TradeResult> {
  if (!POOL_RE.test(token)) return { ok: false, status: 400, error: "token must be a Solana token mint address." };
  const input = parsePriceInput(quote, maxGap);
  if (!input.ok) return { ok: false, status: 400, error: input.error };
  const apiKey = deps.env["COINGECKO_API_KEY"];
  if (apiKey === undefined || apiKey === "") return { ok: false, status: 503, error: "The price check is not configured on this deployment (no CoinGecko key)." };
  const fetchFn = deps.fetchFn ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const dir = mkdtempSync(join(tmpdir(), "tailcall-price-"));
  const ledgerKey = randomBytes(32);
  const cfg: DataConfig = { provider: "key", coingeckoApiKey: apiKey, rpmBudget: 60, ledgerKey, subKeys: deriveSubKeys(ledgerKey), publishEvidenceHashes: false, dataDir: dir, secrets: [apiKey] };
  const rt = openRuntime(cfg, silentLog(), { fetchFn });
  try {
    await refreshKeyStatus(rt, deps.signal);
    const ref = await fetchReference(rt.client, token, deps.signal);
    const at = (deps.now ?? (() => new Date()))().toISOString();
    return { ok: true, receipt: buildPriceReceipt({ token, quote_price_usd: input.quote_price_usd, max_gap_bps: input.max_gap_bps }, ref, at) };
  } catch (e) {
    return { ok: false, status: e instanceof Error && e.name === "AbortError" ? 504 : 502, error: `The price check failed (${e instanceof Error ? e.name : "error"}).` };
  } finally {
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
