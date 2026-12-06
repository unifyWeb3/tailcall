// Shadow resolver: after horizon_ts + delay, read the rule's data and apply the ledger rule
// (packages/core resolve.ts). Never resolves on a failed or invalid response: those retry on
// later ticks, and become Unresolvable (API / INVALID) only after horizon_ts + 6 h.
import { lpHoldGrid, lpPagingDone, noCrashGrid, resolveLpHold, resolveNoCrash, RULES, type Candle, type GridOutcomes, type LpEvent, type Resolution } from "@tailcall/core";
import { checkLiquidityEvents, checkOhlcv, type CoingeckoClient, type EvidenceStore } from "@tailcall/data";
import type { ShadowCallRow, ShadowDb } from "./shadowDb.js";

const N = "/onchain/networks/solana";
/** Wait this long after horizon_ts before the first attempt, so late-indexed data is in. */
export const RESOLVE_DELAY_SECS = 600;
/** Grace after horizon_ts before a persistent failure becomes Unresolvable. */
export const RESOLVE_GRACE_SECS = 6 * 3600;
export const OHLCV_LIMIT = 1000;

// A resolved attempt also carries the candidate-threshold grid (docs/PROPOSAL_RULE_THRESHOLDS.md).
type Attempt = (Resolution & { readonly grid?: GridOutcomes | null }) | { readonly kind: "retry"; readonly failure: "API" | "INVALID"; readonly why: string };

/** What a resolution needs: a shadow row, or a live sealed call (D78). */
export type ResolveTarget = Pick<ShadowCallRow, "pool" | "dex" | "rule_id" | "t0" | "horizon_ts" | "source">;

interface Deps {
  readonly client: CoingeckoClient;
  readonly store: EvidenceStore;
  readonly sdb: ShadowDb;
  readonly nowMs: () => number;
}

async function noCrash(d: Deps, c: ResolveTarget, signal?: AbortSignal): Promise<Attempt> {
  const params = { address: c.pool, aggregate: "1", limit: String(OHLCV_LIMIT), currency: "usd", token: "base", before_timestamp: String(c.horizon_ts) };
  const res = await d.client.get(`${N}/pools/{address}/ohlcv/minute`, params, signal ? { signal } : {});
  if (res.status === 404) return { kind: "unresolvable", code: "GONE", why: "pool 404 at resolution" };
  if (res.status !== 200) return { kind: "retry", failure: "API", why: `HTTP ${res.status}` };
  const checked = checkOhlcv(res.body, 60);
  d.store.markValidity(res.fetchId, checked.ok);
  if (!checked.ok) return { kind: "retry", failure: "INVALID", why: checked.issues[0] ?? "invalid" };
  const list = checked.value.data.attributes.ohlcv_list as Candle[];
  const truncated = list.length >= OHLCV_LIMIT;
  return { ...resolveNoCrash(list, c.t0, c.horizon_ts, truncated), grid: noCrashGrid(list, c.t0, c.horizon_ts, truncated) };
}

async function lpHold(d: Deps, c: ResolveTarget, signal?: AbortSignal): Promise<Attempt> {
  const events: LpEvent[] = [];
  const keys: { key: string; kind: "add" | "remove" }[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let ended = false;
  while (!lpPagingDone(events, c.t0, ended, pages)) {
    const params: Record<string, string> = { address: c.pool, per_page: "50", ...(cursor ? { cursor } : {}) };
    const res = await d.client.get(`${N}/pools/{address}/liquidity_events`, params, signal ? { signal } : {});
    pages++;
    if (res.status === 404) return { kind: "unresolvable", code: "GONE", why: "pool 404 at resolution" };
    if (res.status !== 200) return { kind: "retry", failure: "API", why: `HTTP ${res.status}` };
    const checked = checkLiquidityEvents(res.body);
    d.store.markValidity(res.fetchId, checked.ok);
    if (!checked.ok) return { kind: "retry", failure: "INVALID", why: checked.issues[0] ?? "invalid" };
    for (const e of checked.value.data) {
      const a = e.attributes;
      events.push({ ts: Math.floor(Date.parse(a.block_timestamp) / 1000), kind: a.kind, volumeUsd: a.volume_in_usd });
      keys.push({ key: `${a.tx_hash}:${a.kind}:${a.block_timestamp}:${a.base_token_amount}:${a.quote_token_amount}`, kind: a.kind });
    }
    cursor = checked.value.meta.next_cursor;
    ended = cursor === null;
  }
  // Feeds the LP coverage list: per-DEX add/remove events seen (aggregates only). Calls marked
  // source = 'dev' are resolved but do not feed the aggregates (D62). Probe calls do (D67); the
  // probe runs in its own database, so its counts never mix with the full shadow's.
  if (c.source !== "dev") d.sdb.recordLpEvents(c.dex, c.pool, keys, d.nowMs(), true);
  return { ...resolveLpHold(events, c.t0, c.horizon_ts, ended), grid: lpHoldGrid(events, c.t0, c.horizon_ts, ended) };
}

/** One attempt at a call's rule; transport errors are a retry. Shared by the shadow and the live worker. */
export async function attemptResolution(d: Deps, c: ResolveTarget, signal?: AbortSignal): Promise<Attempt> {
  try {
    return c.rule_id === RULES.NO_CRASH_1H ? await noCrash(d, c, signal) : await lpHold(d, c, signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    return { kind: "retry", failure: "API", why: e instanceof Error ? e.name : "error" };
  }
}

export interface ResolveStats {
  resolved: number;
  unresolvable: number;
  retried: number;
}

export async function resolveDue(d: Deps, limit: number, signal?: AbortSignal): Promise<ResolveStats> {
  const nowSec = Math.floor(d.nowMs() / 1000);
  const stats: ResolveStats = { resolved: 0, unresolvable: 0, retried: 0 };
  for (const c of d.sdb.dueForResolution(nowSec, RESOLVE_DELAY_SECS, limit)) {
    if (signal?.aborted) break;
    let a: Attempt;
    try {
      a = await attemptResolution(d, c, signal);
    } catch {
      break; // aborted
    }
    if (a.kind === "retry") {
      if (nowSec > c.horizon_ts + RESOLVE_GRACE_SECS) {
        d.sdb.finish(c.id, nowSec, { kind: "unresolvable", code: a.failure });
        stats.unresolvable++;
      } else {
        d.sdb.attemptFailed(c.id, `${a.failure}: ${a.why}`);
        stats.retried++;
      }
    } else if (a.kind === "resolved") {
      d.sdb.finish(c.id, nowSec, { kind: "resolved", outcome: a.outcome, grid: a.grid ?? null });
      stats.resolved++;
    } else {
      d.sdb.finish(c.id, nowSec, { kind: "unresolvable", code: a.code });
      stats.unresolvable++;
    }
  }
  return stats;
}
