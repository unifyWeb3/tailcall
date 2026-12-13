// zod schemas for the payloads we depend on, plus the invariants from the research report
// (section C2 Q4). Unknown fields are tolerated (zod strips them); a missing required field is
// a typed failure, never a default. Decimal strings stay strings; comparisons use exact decimals.
import { z } from "zod";
import { absDec, addDec, cmpDec, decimalFromNumber, mulDecInt, parseDecimal, subDec } from "@tailcall/core";

const decimalString = z.string().regex(/^\d+(\.\d+)?([eE][-+]?\d+)?$/, "non-negative decimal string");
const signedDecimalString = z.string().regex(/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/, "decimal string");
const launchpad = z.object({ completed: z.boolean(), graduation_percentage: z.number().nullable().optional() }).nullable().optional();
const isoTime = z.string().datetime({ offset: true });

export const keyStatusSchema = z.object({
  plan: z.string().min(1),
  rate_limit_request_per_minute: z.number().int().positive(),
  monthly_call_credit: z.number().int().positive(),
  current_total_monthly_calls: z.number().int().nonnegative(),
  current_remaining_monthly_calls: z.number().int(),
});
export type KeyStatusPayload = z.infer<typeof keyStatusSchema>;

const txWindow = z.object({ buys: z.number().int().nonnegative(), sells: z.number().int().nonnegative(), buyers: z.number().int().nonnegative(), sellers: z.number().int().nonnegative() });

export const poolDetailSchema = z.object({
  data: z.object({
    id: z.string(),
    type: z.literal("pool"),
    attributes: z.object({
      address: z.string().min(1),
      reserve_in_usd: decimalString,
      base_token_price_usd: decimalString,
      quote_token_balance: decimalString.nullable(),
      base_token_liquidity_usd: decimalString.nullable(),
      quote_token_liquidity_usd: decimalString.nullable(),
      locked_liquidity_percentage: decimalString.nullable(),
      pool_created_at: isoTime,
      transactions: z.object({ h1: txWindow }).catchall(txWindow),
      price_change_percentage: z.record(z.string(), signedDecimalString.nullable()).optional(),
      volume_usd: z.record(z.string(), decimalString.nullable()).optional(),
      launchpad_details: launchpad,
    }),
    relationships: z
      .object({ dex: z.object({ data: z.object({ id: z.string() }) }), base_token: z.object({ data: z.object({ id: z.string() }) }) })
      .loose(),
  }),
});
export type PoolDetail = z.infer<typeof poolDetailSchema>;

const finite = z.number().finite();
export const ohlcvSchema = z.object({
  data: z.object({
    attributes: z.object({
      ohlcv_list: z.array(z.tuple([z.number().int().nonnegative(), finite, finite, finite, finite, finite])),
    }),
  }),
});
export type Ohlcv = z.infer<typeof ohlcvSchema>;

export const liquidityEventsSchema = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        block_timestamp: isoTime,
        kind: z.enum(["add", "remove"]),
        base_token_amount: decimalString,
        quote_token_amount: decimalString,
        volume_in_usd: decimalString.nullable(),
        tx_hash: z.string().min(1),
      }),
    }),
  ),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
export type LiquidityEvents = z.infer<typeof liquidityEventsSchema>;

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issues: readonly string[] };

function parseJson(body: Uint8Array): Checked<unknown> {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) };
  } catch {
    return { ok: false, issues: ["body is not valid UTF-8 JSON"] };
  }
}

function withSchema<T>(schema: z.ZodType<T>, body: Uint8Array, invariants: (v: T) => string[]): Checked<T> {
  const j = parseJson(body);
  if (!j.ok) return j;
  const r = schema.safeParse(j.value);
  if (!r.success) return { ok: false, issues: r.error.issues.map((i) => `${i.path.join("/")}: ${i.message}`) };
  const issues = invariants(r.data);
  return issues.length ? { ok: false, issues } : { ok: true, value: r.data };
}

export function checkKeyStatus(body: Uint8Array): Checked<KeyStatusPayload> {
  return withSchema(keyStatusSchema, body, (k) =>
    k.current_total_monthly_calls + k.current_remaining_monthly_calls > k.monthly_call_credit * 2 ? ["used + remaining is far above the monthly credit"] : [],
  );
}

export function checkPoolDetail(body: Uint8Array, requestedAddress: string, fetchedAtMs: number): Checked<PoolDetail> {
  return withSchema(poolDetailSchema, body, (p) => {
    const a = p.data.attributes;
    const issues: string[] = [];
    if (!p.data.id.startsWith("solana_")) issues.push("pool id does not start with solana_");
    if (a.address !== requestedAddress) issues.push("attributes.address differs from the requested pool");
    if (Date.parse(a.pool_created_at) > fetchedAtMs) issues.push("pool_created_at is after fetched_at");
    if (a.base_token_liquidity_usd !== null && a.quote_token_liquidity_usd !== null) {
      const reserve = parseDecimal(a.reserve_in_usd);
      const gap = absDec(subDec(addDec(parseDecimal(a.base_token_liquidity_usd), parseDecimal(a.quote_token_liquidity_usd)), reserve));
      // |base + quote - reserve| <= 0.5% of reserve  ⇔  1000·gap <= 5·reserve
      if (cmpDec(mulDecInt(gap, 1000n), mulDecInt(reserve, 5n)) > 0) issues.push("base + quote liquidity differs from reserve_in_usd by more than 0.5%");
    }
    return issues;
  });
}

/** `intervalSecs` is 60 for minute candles with aggregate=1. */
export function checkOhlcv(body: Uint8Array, intervalSecs: number): Checked<Ohlcv> {
  return withSchema(ohlcvSchema, body, (o) => {
    const issues: string[] = [];
    o.data.attributes.ohlcv_list.forEach(([ts, open, high, low, close, volume], i, list) => {
      if (ts % intervalSecs !== 0) issues.push(`candle ${i}: timestamp not aligned to ${intervalSecs}s`);
      const prev = list[i - 1];
      if (prev && ts >= prev[0]) issues.push(`candle ${i}: timestamps not strictly decreasing`);
      const [dO, dH, dL, dC] = [open, high, low, close].map(decimalFromNumber) as [ReturnType<typeof decimalFromNumber>, ReturnType<typeof decimalFromNumber>, ReturnType<typeof decimalFromNumber>, ReturnType<typeof decimalFromNumber>];
      const lo = cmpDec(dO, dC) <= 0 ? dO : dC;
      const hi = cmpDec(dO, dC) <= 0 ? dC : dO;
      if (cmpDec(dL, lo) > 0 || cmpDec(hi, dH) > 0) issues.push(`candle ${i}: low <= min(open, close) <= max(open, close) <= high violated`);
      if (low < 0 || volume < 0) issues.push(`candle ${i}: negative low or volume`);
    });
    return issues;
  });
}

export function checkLiquidityEvents(body: Uint8Array): Checked<LiquidityEvents> {
  return withSchema(liquidityEventsSchema, body, (l) => {
    const issues: string[] = [];
    l.data.forEach((e, i) => {
      const a = e.attributes;
      const zero = { coef: 0n, exp: 0 };
      // Single-sided events are possible, so each amount may be 0, but not both.
      if (cmpDec(parseDecimal(a.base_token_amount), zero) === 0 && cmpDec(parseDecimal(a.quote_token_amount), zero) === 0) issues.push(`event ${i}: both amounts are zero`);
      const prev = l.data[i - 1];
      if (prev && Date.parse(a.block_timestamp) > Date.parse(prev.attributes.block_timestamp)) issues.push(`event ${i}: block_timestamp not monotonic within the page`);
    });
    return issues;
  });
}

export const poolListSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      attributes: z.object({ address: z.string().min(1), pool_created_at: isoTime.nullable(), reserve_in_usd: decimalString.nullable() }),
      relationships: z.object({ dex: z.object({ data: z.object({ id: z.string() }) }), base_token: z.object({ data: z.object({ id: z.string() }) }) }).loose(),
    }),
  ),
});
export type PoolList = z.infer<typeof poolListSchema>;

export const tokenInfoSchema = z.object({
  data: z.object({
    id: z.string(),
    attributes: z.object({
      address: z.string().min(1),
      name: z.string().nullable(),
      symbol: z.string().nullable(),
      gt_score: z.number().finite().nullable(),
      holders: z
        .object({ count: z.number().int().nullable(), distribution_percentage: z.object({ top_10: decimalString.nullable() }).loose().nullable() })
        .nullable(),
      mint_authority: z.string().nullable(),
      freeze_authority: z.string().nullable(),
      is_honeypot: z.union([z.string(), z.boolean()]).nullable(),
      launchpad_details: launchpad,
    }),
  }),
});
export type TokenInfo = z.infer<typeof tokenInfoSchema>;

export const topHoldersSchema = z.object({
  data: z.object({
    attributes: z.object({
      holders: z.array(z.object({ rank: z.number().int().positive(), address: z.string(), percentage: decimalString.nullable() })),
    }),
  }),
});
export type TopHolders = z.infer<typeof topHoldersSchema>;

export const tradesSchema = z.object({
  data: z.array(z.object({ attributes: z.object({ kind: z.enum(["buy", "sell"]), volume_in_usd: decimalString.nullable(), block_timestamp: isoTime }) })),
});
export type Trades = z.infer<typeof tradesSchema>;

export function checkPoolList(body: Uint8Array): Checked<PoolList> {
  return withSchema(poolListSchema, body, (l) => l.data.filter((p) => !p.id.startsWith("solana_")).map((p) => `pool ${p.id.slice(0, 20)} is not on solana`));
}

export function checkTokenInfo(body: Uint8Array, requestedAddress: string): Checked<TokenInfo> {
  return withSchema(tokenInfoSchema, body, (t) => (t.data.attributes.address === requestedAddress ? [] : ["token address differs from the requested one"]));
}

// Token price by contract address (/onchain/simple/networks/solana/token_price/{addresses}). Every map
// is keyed by the requested address; an address CoinGecko does not know is simply absent.
const byAddress = <T extends z.ZodType>(v: T) => z.record(z.string(), v);
export const simpleTokenPriceSchema = z.object({
  data: z.object({
    attributes: z.object({
      token_prices: byAddress(decimalString.nullable()),
      total_reserve_in_usd: byAddress(decimalString.nullable()).optional(),
      h24_volume_usd: byAddress(decimalString.nullable()).optional(),
      last_trade_timestamp: byAddress(z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).nullable()).optional(),
    }).loose(),
  }).loose(),
}).loose();
export type SimpleTokenPrice = z.infer<typeof simpleTokenPriceSchema>;

export function checkSimpleTokenPrice(body: Uint8Array): Checked<SimpleTokenPrice> {
  return withSchema(simpleTokenPriceSchema, body, () => []);
}

export function checkTopHolders(body: Uint8Array): Checked<TopHolders> {
  return withSchema(topHoldersSchema, body, () => []);
}

export function checkTrades(body: Uint8Array): Checked<Trades> {
  return withSchema(tradesSchema, body, () => []);
}

const txH1 = z.object({ h1: z.object({ buyers: z.number().int().nonnegative(), sellers: z.number().int().nonnegative() }).loose() }).loose();
export const poolMultiSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      attributes: z.object({
        address: z.string().min(1),
        pool_created_at: isoTime.nullable(),
        reserve_in_usd: decimalString.nullable(),
        quote_token_liquidity_usd: decimalString.nullable().optional(),
        transactions: txH1.optional(),
        launchpad_details: launchpad,
      }),
      relationships: z.object({ dex: z.object({ data: z.object({ id: z.string() }) }), base_token: z.object({ data: z.object({ id: z.string() }) }) }).loose(),
    }),
  ),
});
export type PoolMulti = z.infer<typeof poolMultiSchema>;

/** pools/multi drops unknown addresses silently (api-contract row 7): returned ⊆ requested. */
export function checkPoolMulti(body: Uint8Array, requested: readonly string[]): Checked<PoolMulti> {
  return withSchema(poolMultiSchema, body, (m) => m.data.filter((p) => !requested.includes(p.attributes.address)).map((p) => `pool ${p.attributes.address.slice(0, 12)} was not requested`));
}
