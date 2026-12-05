// Featurizer (section 7.2): pure code turns evidence into named values. Every raw feature carries
// its evidence name and JSON pointer; derived features name their inputs and formula. The LLM
// never computes a number. A missing value is null, never 0 (engineering rule 6).
import { addDec, cmpDec, DEC_ZERO, decimalFromNumber, decToString, parseDecimal, resolvePointer, type Dec } from "@tailcall/core";
import type { EvidenceName } from "./endpoints.js";
import type { EvidenceSet } from "./evidenceSet.js";

export type FeatureKind = "numeric" | "categorical" | "temporal";

export interface RawSource {
  readonly evidence: EvidenceName;
  readonly pointer: string;
}

export interface Feature {
  readonly name: string;
  readonly kind: FeatureKind;
  /** Decimal string, category or ISO time; null when the evidence lacks it. */
  readonly value: string | null;
  readonly unit: string;
  readonly source: RawSource | { readonly derivedFrom: readonly EvidenceName[]; readonly formula: string };
}

interface RawDef {
  readonly name: string;
  readonly kind: FeatureKind;
  readonly evidence: EvidenceName;
  readonly pointer: string;
  readonly unit: string;
}

const P = "/data/attributes";
const RAW: readonly RawDef[] = [
  { name: "reserve_usd", kind: "numeric", evidence: "pool_detail", pointer: `${P}/reserve_in_usd`, unit: "USD" },
  { name: "quote_liquidity_usd", kind: "numeric", evidence: "pool_detail", pointer: `${P}/quote_token_liquidity_usd`, unit: "USD" },
  { name: "base_liquidity_usd", kind: "numeric", evidence: "pool_detail", pointer: `${P}/base_token_liquidity_usd`, unit: "USD" },
  { name: "price_usd", kind: "numeric", evidence: "pool_detail", pointer: `${P}/base_token_price_usd`, unit: "USD" },
  { name: "pool_created_at", kind: "temporal", evidence: "pool_detail", pointer: `${P}/pool_created_at`, unit: "ISO time" },
  { name: "locked_liquidity_pct", kind: "numeric", evidence: "pool_detail", pointer: `${P}/locked_liquidity_percentage`, unit: "%" },
  ...(["m5", "h1", "h6", "h24"] as const).map((k): RawDef => ({ name: `price_change_${k}_pct`, kind: "numeric", evidence: "pool_detail", pointer: `${P}/price_change_percentage/${k}`, unit: "%" })),
  ...(["m5", "h1", "h6", "h24"] as const).map((k): RawDef => ({ name: `volume_${k}_usd`, kind: "numeric", evidence: "pool_detail", pointer: `${P}/volume_usd/${k}`, unit: "USD" })),
  ...(["buys", "sells", "buyers", "sellers"] as const).map((k): RawDef => ({ name: `h1_${k}`, kind: "numeric", evidence: "pool_detail", pointer: `${P}/transactions/h1/${k}`, unit: "count" })),
  ...(["buys", "sells"] as const).map((k): RawDef => ({ name: `h24_${k}`, kind: "numeric", evidence: "pool_detail", pointer: `${P}/transactions/h24/${k}`, unit: "count" })),
  { name: "dex", kind: "categorical", evidence: "pool_detail", pointer: "/data/relationships/dex/data/id", unit: "id" },
  { name: "gt_score", kind: "numeric", evidence: "token_info", pointer: `${P}/gt_score`, unit: "score 0-100" },
  { name: "holders_count", kind: "numeric", evidence: "token_info", pointer: `${P}/holders/count`, unit: "count" },
  { name: "top10_holders_pct", kind: "numeric", evidence: "token_info", pointer: `${P}/holders/distribution_percentage/top_10`, unit: "%" },
  { name: "mint_authority", kind: "categorical", evidence: "token_info", pointer: `${P}/mint_authority`, unit: "yes/no" },
  { name: "freeze_authority", kind: "categorical", evidence: "token_info", pointer: `${P}/freeze_authority`, unit: "yes/no" },
  { name: "is_honeypot", kind: "categorical", evidence: "token_info", pointer: `${P}/is_honeypot`, unit: "category" },
];

/** Scalar at `pointer` as a string, or null when absent, null or not a scalar. */
export function scalarAt(doc: unknown, pointer: string): string | null {
  let v: unknown;
  try {
    v = resolvePointer(doc, pointer);
  } catch {
    return null;
  }
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number" && Number.isFinite(v)) return Object.is(v, -0) ? "0" : String(v);
  return null;
}

/** a / b rounded half-up to `scale` decimals; undefined when b is 0. Display only. */
export function divDec(a: Dec, b: Dec, scale = 4): Dec | undefined {
  if (b.coef === 0n) return undefined;
  // a/b = (a.coef/b.coef) × 10^(a.exp-b.exp); want an integer q with value q × 10^-scale.
  const shift = a.exp - b.exp + scale;
  let num = a.coef;
  let den = b.coef;
  if (shift >= 0) num *= 10n ** BigInt(shift);
  else den *= 10n ** BigInt(-shift);
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const q = num >= 0n ? (2n * num + den) / (2n * den) : -((2n * -num + den) / (2n * den));
  return { coef: q, exp: -scale };
}

const dec = (s: string | null): Dec | undefined => {
  if (s === null) return undefined;
  try {
    return parseDecimal(s);
  } catch {
    return undefined;
  }
};
const str = (d: Dec | undefined): string | null => (d === undefined ? null : decToString(d));

type Candle = readonly [number, number, number, number, number, number];
function candlesOf(doc: unknown): Candle[] {
  try {
    const list = resolvePointer(doc, "/data/attributes/ohlcv_list");
    return Array.isArray(list) ? (list as Candle[]) : [];
  } catch {
    return [];
  }
}

function arrayAt(doc: unknown, pointer: string): unknown[] {
  try {
    const v = resolvePointer(doc, pointer);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Features from whatever valid evidence exists; `nowSec` is the featurization time. */
export function featurize(set: EvidenceSet, nowSec: number, poolAddress: string): Feature[] {
  const out: Feature[] = [];
  const valid = (n: EvidenceName): unknown => {
    const it = set.get(n);
    return it && it.valid ? it.json : undefined;
  };

  for (const d of RAW) {
    const doc = valid(d.evidence);
    if (doc === undefined) continue;
    out.push({ name: d.name, kind: d.kind, value: scalarAt(doc, d.pointer), unit: d.unit, source: { evidence: d.evidence, pointer: d.pointer } });
  }

  const pool = valid("pool_detail");
  if (pool !== undefined) {
    const created = scalarAt(pool, `${P}/pool_created_at`);
    const ms = created === null ? NaN : Date.parse(created);
    out.push({
      name: "age_minutes",
      kind: "numeric",
      value: Number.isFinite(ms) ? String(Math.floor((nowSec * 1000 - ms) / 60_000)) : null,
      unit: "minutes",
      source: { derivedFrom: ["pool_detail"], formula: "floor((now - pool_created_at) / 60 s)" },
    });
    const b = dec(scalarAt(pool, `${P}/transactions/h1/buyers`));
    const s = dec(scalarAt(pool, `${P}/transactions/h1/sellers`));
    out.push({ name: "h1_buyers_plus_sellers", kind: "numeric", value: b && s ? str(addDec(b, s)) : null, unit: "count", source: { derivedFrom: ["pool_detail"], formula: "h1 buyers + h1 sellers" } });
  }

  const ohlcv = valid("ohlcv_minute");
  if (ohlcv !== undefined) {
    const candles = candlesOf(ohlcv).filter((c) => c[0] + 60 <= nowSec && c[0] >= nowSec - 3660);
    const last = candles.reduce<Candle | undefined>((a, c) => (a === undefined || c[0] > a[0] ? c : a), undefined);
    let minLow: Dec | undefined;
    for (const c of candles) {
      const l = decimalFromNumber(c[3]);
      if (minLow === undefined || cmpDec(l, minLow) < 0) minLow = l;
    }
    const lastClose = last ? decimalFromNumber(last[4]) : undefined;
    out.push({ name: "candles_last_60m", kind: "numeric", value: String(candles.length), unit: "count", source: { derivedFrom: ["ohlcv_minute"], formula: "complete 1-minute candles in the last hour" } });
    out.push({
      name: "low_60m_over_last_close",
      kind: "numeric",
      value: minLow && lastClose ? str(divDec(minLow, lastClose)) : null,
      unit: "ratio",
      source: { derivedFrom: ["ohlcv_minute"], formula: "min low over the last hour / latest close" },
    });
    out.push({
      name: "minutes_since_last_candle",
      kind: "numeric",
      value: last ? String(Math.floor((nowSec - (last[0] + 60)) / 60)) : null,
      unit: "minutes",
      source: { derivedFrom: ["ohlcv_minute"], formula: "minutes since the latest complete candle ended" },
    });
  }

  const holders = valid("top_holders");
  if (holders !== undefined) {
    const rows = arrayAt(holders, "/data/attributes/holders") as { address?: unknown; percentage?: unknown }[];
    // The pool itself shows up among top holders (api-contract row 22): exclude it.
    const others = rows.filter((r) => r.address !== poolAddress).map((r) => dec(typeof r.percentage === "string" ? r.percentage : null));
    const top = others[0];
    const sum10 = others.slice(0, 10).reduce<Dec | undefined>((a, d) => (a === undefined || d === undefined ? undefined : addDec(a, d)), DEC_ZERO);
    out.push({ name: "largest_holder_pct_ex_pool", kind: "numeric", value: str(top), unit: "%", source: { derivedFrom: ["top_holders"], formula: "largest holder share, pool account excluded" } });
    out.push({ name: "top10_pct_ex_pool", kind: "numeric", value: others.length ? str(sum10) : null, unit: "%", source: { derivedFrom: ["top_holders"], formula: "sum of the 10 largest non-pool holders" } });
  }

  const trades = valid("recent_trades");
  if (trades !== undefined) {
    const rows = arrayAt(trades, "/data") as { attributes?: { kind?: unknown; volume_in_usd?: unknown; block_timestamp?: unknown } }[];
    const hour = rows.filter((r) => typeof r.attributes?.block_timestamp === "string" && Date.parse(r.attributes.block_timestamp) >= (nowSec - 3600) * 1000);
    const sum = (kind: string): { n: number; usd: Dec | undefined } => {
      const sel = hour.filter((r) => r.attributes?.kind === kind);
      const usd = sel.reduce<Dec | undefined>((a, r) => {
        const v = typeof r.attributes?.volume_in_usd === "string" ? dec(r.attributes.volume_in_usd) : undefined;
        return a === undefined || v === undefined ? undefined : addDec(a, v);
      }, DEC_ZERO);
      return { n: sel.length, usd };
    };
    const buys = sum("buy");
    const sells = sum("sell");
    const src = { derivedFrom: ["recent_trades"] as const };
    out.push({ name: "trades_1h_buys", kind: "numeric", value: String(buys.n), unit: "count", source: { ...src, formula: "buys among the latest trades in the last hour" } });
    out.push({ name: "trades_1h_sells", kind: "numeric", value: String(sells.n), unit: "count", source: { ...src, formula: "sells among the latest trades in the last hour" } });
    out.push({ name: "trades_1h_buy_usd", kind: "numeric", value: str(buys.usd), unit: "USD", source: { ...src, formula: "sum of buy volume_in_usd, last hour" } });
    out.push({ name: "trades_1h_sell_usd", kind: "numeric", value: str(sells.usd), unit: "USD", source: { ...src, formula: "sum of sell volume_in_usd, last hour" } });
  }

  const lp = valid("liquidity_events");
  if (lp !== undefined) {
    const rows = arrayAt(lp, "/data") as { attributes?: { kind?: unknown; volume_in_usd?: unknown; block_timestamp?: unknown } }[];
    const hour = rows.filter((r) => typeof r.attributes?.block_timestamp === "string" && Date.parse(r.attributes.block_timestamp) >= (nowSec - 3600) * 1000);
    const agg = (kind: string): { n: number; usd: Dec | undefined } => {
      const sel = hour.filter((r) => r.attributes?.kind === kind);
      const usd = sel.reduce<Dec | undefined>((a, r) => {
        const v = typeof r.attributes?.volume_in_usd === "string" ? dec(r.attributes.volume_in_usd) : undefined;
        return a === undefined || v === undefined ? undefined : addDec(a, v);
      }, DEC_ZERO);
      return { n: sel.length, usd };
    };
    const adds = agg("add");
    const removes = agg("remove");
    const src = { derivedFrom: ["liquidity_events"] as const };
    out.push({ name: "lp_1h_adds", kind: "numeric", value: String(adds.n), unit: "count", source: { ...src, formula: "add events in the last hour" } });
    out.push({ name: "lp_1h_removes", kind: "numeric", value: String(removes.n), unit: "count", source: { ...src, formula: "remove events in the last hour" } });
    out.push({ name: "lp_1h_removed_usd", kind: "numeric", value: str(removes.usd), unit: "USD", source: { ...src, formula: "gross volume_in_usd removed, last hour" } });
  }

  const five = valid("ohlcv_5m");
  if (five !== undefined) {
    const candles = candlesOf(five).filter((c) => c[0] + 300 <= nowSec);
    const last = candles.reduce<Candle | undefined>((a, c) => (a === undefined || c[0] > a[0] ? c : a), undefined);
    let minLow: Dec | undefined;
    for (const c of candles) {
      const l = decimalFromNumber(c[3]);
      if (minLow === undefined || cmpDec(l, minLow) < 0) minLow = l;
    }
    out.push({
      name: "low_24h_over_last_close",
      kind: "numeric",
      value: minLow && last ? str(divDec(minLow, decimalFromNumber(last[4]))) : null,
      unit: "ratio",
      source: { derivedFrom: ["ohlcv_5m"], formula: "min 5-minute low over 24 h / latest close" },
    });
  }
  return out;
}
