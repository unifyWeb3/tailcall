// The purge over every local store (README, Data and terms): data/ and, when it exists, the probe
// shadow's store data/probe/ (D67), under the same 24 h rule. `pnpm purge [--all]` calls this; every
// worker tick also purges its own store.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import type { Clock } from "./clock.js";
import type { DataConfig } from "./config.js";
import { purgeDerived } from "./db.js";
import { PAYLOAD_MAX_AGE_MS } from "./evidenceStore.js";
import { openRuntime } from "./runtime.js";

export interface StorePurge {
  readonly store: "data" | "data/probe" | "data/live" | "data/rehearsal";
  readonly mode: "all" | "older-than-24h";
  readonly files_deleted: number;
  readonly rows_marked_purged: number;
  readonly cards_purged: number;
  readonly llm_transcripts_purged: number;
}

/** The stores to purge: data/ always, data/probe/ when its database exists. */
export function storeDirs(dataDir: string): { name: StorePurge["store"]; dir: string }[] {
  // data/live and data/rehearsal: the live worker's scratch stores (D78, D82).
  const extra = (["probe", "live", "rehearsal"] as const).filter((n) => existsSync(join(dataDir, n, "tailcall.db"))).map((n) => ({ name: `data/${n}` as const, dir: join(dataDir, n) }));
  return [{ name: "data", dir: dataDir }, ...extra];
}

export function purgeStores(cfg: DataConfig, log: Logger, all: boolean, clock: Clock): StorePurge[] {
  const out: StorePurge[] = [];
  for (const s of storeDirs(cfg.dataDir)) {
    const rt = openRuntime({ ...cfg, provider: "replay", dataDir: s.dir }, log, { clock });
    try {
      const r = all ? rt.store.purgeAll() : rt.store.purge();
      const d = purgeDerived(rt.db, clock.nowMs(), all ? -1 : PAYLOAD_MAX_AGE_MS);
      out.push({ store: s.name, mode: all ? "all" : "older-than-24h", files_deleted: r.filesDeleted, rows_marked_purged: r.rowsMarked, cards_purged: d.cards, llm_transcripts_purged: d.llm });
    } finally {
      rt.close();
    }
  }
  return out;
}
