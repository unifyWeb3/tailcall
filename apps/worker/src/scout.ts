// Scout: the candidate universe is Solana pools from new_pools and trending_pools (ledger
// section 3). New pools are too young when listed, so they wait in a watchlist until they can be
// 30 minutes old at t0; one batched pools/multi read (≤ 30 addresses, 1 credit) then drops the
// ones that already fail the cheap universe checks before any per-pool spend.
import { cmpDec, parseDecimal } from "@tailcall/core";
import { checkPoolList, checkPoolMulti, type CoingeckoClient, type EvidenceStore, type Rng } from "@tailcall/data";
import type { Candidate } from "@tailcall/agent";
import type { ShadowDb } from "./shadowDb.js";

const N = "/onchain/networks/solana";
export const MULTI_MAX = 30;

export interface ScoutConfig {
  readonly newPoolPages: number;
  readonly trendingDurations: readonly string[];
  /** A pool must be at least this old when picked (t0 adds ≥ 3 more minutes). */
  readonly minAgeMs: number;
  readonly maxAgeMs: number;
  readonly recheckMs: number;
}

export const DEFAULT_SCOUT: ScoutConfig = {
  newPoolPages: 2,
  trendingDurations: ["1h"],
  minAgeMs: 27 * 60_000,
  maxAgeMs: 24 * 3_600_000,
  recheckMs: 60 * 60_000,
};

const strip = (id: string): string => id.replace(/^solana_/, "");
const geDec = (a: string | null | undefined, min: string): boolean => {
  if (a === null || a === undefined) return false;
  try {
    return cmpDec(parseDecimal(a), parseDecimal(min)) >= 0;
  } catch {
    return false;
  }
};

export interface ScoutResult {
  readonly listed: number;
  readonly prefiltered: number;
  /**
   * Aggregate funnel counts (D71): pools due and checked, failures per prefilter criterion, pools
   * failing only that criterion, pools that would pass at one relaxed threshold (all else passing),
   * and eligible pools left out by the per-tick cap. Counts only.
   */
  readonly funnel: Readonly<Record<string, number>>;
  readonly candidates: Candidate[];
  readonly credits: number;
}

export async function scout(deps: { client: CoingeckoClient; store: EvidenceStore; sdb: ShadowDb; nowMs: () => number; rng: Rng }, cfg: ScoutConfig, limit: number, signal?: AbortSignal): Promise<ScoutResult> {
  const { client, store, sdb } = deps;
  let listed = 0;
  let credits = 0;
  const lists: { endpoint: string; params: Record<string, string>; source: "new_pools" | "trending_pools" }[] = [
    ...Array.from({ length: cfg.newPoolPages }, (_, i) => ({ endpoint: `${N}/new_pools`, params: { page: String(i + 1) }, source: "new_pools" as const })),
    ...cfg.trendingDurations.map((d) => ({ endpoint: `${N}/trending_pools`, params: { duration: d, page: "1" }, source: "trending_pools" as const })),
  ];
  for (const l of lists) {
    const res = await client.get(l.endpoint, l.params, signal ? { signal } : {});
    credits += res.creditCost;
    const checked = res.status === 200 ? checkPoolList(res.body) : { ok: false as const, issues: [] };
    store.markValidity(res.fetchId, checked.ok);
    if (!checked.ok) continue;
    for (const p of checked.value.data) {
      if (p.attributes.pool_created_at === null) continue;
      listed++;
      sdb.watch({
        pool: p.attributes.address,
        base_token: strip(p.relationships.base_token.data.id),
        dex: p.relationships.dex.data.id,
        source: l.source,
        created_at_ms: Date.parse(p.attributes.pool_created_at),
        first_seen_ms: deps.nowMs(),
      });
    }
  }

  const funnel: Record<string, number> = { listed: 0, due: 0, checked: 0, prefilter_pass: 0, cap_dropped: 0 };
  const bump = (k: string): void => {
    funnel[k] = (funnel[k] ?? 0) + 1;
  };
  funnel["listed"] = listed;
  const due = sdb.due(deps.nowMs(), cfg.minAgeMs, cfg.maxAgeMs, cfg.recheckMs, MULTI_MAX);
  funnel["due"] = due.length;
  if (due.length === 0) return { listed, prefiltered: 0, candidates: [], credits, funnel };
  const res = await client.get(`${N}/pools/multi/{addresses}`, { addresses: due.map((d) => d.pool).join(","), include_composition: "true" }, signal ? { signal } : {});
  credits += res.creditCost;
  const checked = res.status === 200 ? checkPoolMulti(res.body, due.map((d) => d.pool)) : { ok: false as const, issues: [] };
  store.markValidity(res.fetchId, checked.ok);
  for (const d of due) sdb.checked(d.pool, deps.nowMs());
  if (!checked.ok) return { listed, prefiltered: 0, candidates: [], credits, funnel };

  const byPool = new Map(due.map((d) => [d.pool, d]));
  const candidates: Candidate[] = [];
  for (const p of checked.value.data) {
    const a = p.attributes;
    const h1 = a.transactions?.h1;
    const txns = h1 === undefined ? null : h1.buyers + h1.sellers;
    const fails = {
      launchpad: a.launchpad_details?.completed === false,
      reserve: !geDec(a.reserve_in_usd, "10000"),
      quote_liquidity: !geDec(a.quote_token_liquidity_usd, "2500"),
      txns_h1: txns === null || txns < 10,
    };
    const failed = Object.entries(fails).filter(([, f]) => f).map(([k]) => k);
    const ok = failed.length === 0;
    bump("checked");
    for (const k of failed) bump(`fail:${k}`);
    if (failed.length === 1) {
      const only = failed[0] as string;
      bump(`only:${only}`);
      // Would pass at one relaxed threshold, everything else passing.
      if (only === "reserve" && geDec(a.reserve_in_usd, "5000")) bump("pass_if:reserve>=5000");
      if (only === "quote_liquidity" && geDec(a.quote_token_liquidity_usd, "1000")) bump("pass_if:quote_liquidity>=1000");
      if (only === "txns_h1" && txns !== null && txns >= 5) bump("pass_if:txns_h1>=5");
    }
    const w = byPool.get(a.address);
    if (ok && w) candidates.push({ pool: a.address, baseToken: w.base_token, dex: w.dex, source: w.source === "trending_pools" ? "trending_pools" : "new_pools" });
  }
  // Seeded random order among the eligible candidates (claim ledger addendum 2026-12-05): ordering
  // by liquidity would pick the pools least likely to crash and leave NO_CRASH without NO outcomes.
  // Sort by address first so the shuffle depends only on the set and the seed, not on API order.
  candidates.sort((x, y) => (x.pool < y.pool ? -1 : x.pool > y.pool ? 1 : 0));
  funnel["prefilter_pass"] = candidates.length;
  funnel["cap_dropped"] = Math.max(0, candidates.length - limit);
  return { listed, prefiltered: candidates.length, candidates: seededShuffle(candidates, deps.rng).slice(0, limit), credits, funnel };
}

/** The candidate-order seed: the tick's start minute (UTC, minutes since epoch), as uint32. */
export function orderSeedOf(tickStartMs: number): number {
  return Math.floor(tickStartMs / 60_000) >>> 0;
}

/** Fisher–Yates with the injected RNG; returns a new array. */
export function seededShuffle<T>(xs: readonly T[], rng: Rng): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}
