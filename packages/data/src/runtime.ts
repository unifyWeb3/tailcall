// Wires config, DB, evidence store, credit ledger, provider and client for CLIs and the worker.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { CoingeckoClient } from "./client.js";
import { realClock, realRng, type Clock, type Rng } from "./clock.js";
import type { DataConfig } from "./config.js";
import { CreditLedger, type KeyStatus } from "./credits.js";
import { openDb, type Db } from "./db.js";
import { DataError } from "./errors.js";
import { EvidenceStore } from "./evidenceStore.js";
import { writeFileAtomic } from "./fsutil.js";
import { KeylessProvider, KeyProvider, ReplayProvider, type DataProvider, type FetchFn } from "./providers.js";
import { checkKeyStatus } from "./schemas.js";

export interface Runtime {
  readonly db: Db;
  readonly store: EvidenceStore;
  readonly credits: CreditLedger;
  readonly client: CoingeckoClient;
  readonly provider: DataProvider;
  close(): void;
}

/** Keyless shares the IP-wide public limit (about 5/min); stay under it. */
export const KEYLESS_RPM = 4;

export function openRuntime(cfg: DataConfig, log: Logger, deps: { fetchFn?: FetchFn; clock?: Clock; rng?: Rng } = {}): Runtime {
  const clock = deps.clock ?? realClock;
  const fetchFn: FetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const db = openDb(join(cfg.dataDir, "tailcall.db"));
  const store = new EvidenceStore(db, join(cfg.dataDir, "evidence"), cfg.subKeys, clock);
  const credits = new CreditLedger(db, clock);
  let provider: DataProvider;
  if (cfg.provider === "key") {
    if (cfg.coingeckoApiKey === undefined) throw new DataError("key provider selected without a key");
    provider = new KeyProvider(cfg.coingeckoApiKey, fetchFn, clock);
  } else if (cfg.provider === "keyless") {
    provider = new KeylessProvider(fetchFn, clock);
  } else {
    provider = new ReplayProvider(store);
  }
  const client = new CoingeckoClient({
    provider,
    store,
    credits,
    clock,
    rng: deps.rng ?? realRng,
    log,
    rpm: cfg.provider === "keyless" ? KEYLESS_RPM : cfg.rpmBudget,
    secrets: cfg.secrets,
    writeFile: writeFileAtomic,
  });
  return { db, store, credits, client, provider, close: () => db.close() };
}

/** Reads /key (1 credit), validates it and saves it for the headroom guard. */
export async function refreshKeyStatus(rt: Runtime, signal?: AbortSignal): Promise<{ status: KeyStatus; fetchId: number; httpStatus: number; fetchedAtMs: number }> {
  const res = await rt.client.get("/key", {}, { headroomExempt: true, ...(signal ? { signal } : {}) });
  const checked = checkKeyStatus(res.body);
  rt.store.markValidity(res.fetchId, checked.ok && res.status === 200);
  if (res.status !== 200 || !checked.ok) throw new DataError(`/key returned ${res.status}${checked.ok ? "" : `: ${checked.issues.join("; ")}`}`);
  const k = checked.value;
  const status: KeyStatus = {
    fetchedAtMs: res.fetchedAtMs,
    plan: k.plan,
    rpm: k.rate_limit_request_per_minute,
    monthlyCredit: k.monthly_call_credit,
    used: k.current_total_monthly_calls,
    remaining: k.current_remaining_monthly_calls,
  };
  rt.credits.saveKeyStatus(status);
  return { status, fetchId: res.fetchId, httpStatus: res.status, fetchedAtMs: res.fetchedAtMs };
}
