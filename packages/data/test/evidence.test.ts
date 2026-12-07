import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";
import { EvidenceIntegrityError, EvidenceStore, FakeClock, openDb, openRuntime, purgeStores, storeDirs, writeFileAtomic, type DataConfig, type Db } from "../src/index.js";
import { enc, SUBKEYS, T0, tempDir } from "./helpers.js";

const H = 60 * 60 * 1000;
let cleanup: () => void;
afterEach(() => cleanup());

function setup(): { db: Db; store: EvidenceStore; clock: FakeClock; dir: string; evDir: string } {
  const t = tempDir();
  cleanup = t.cleanup;
  const clock = new FakeClock(T0);
  const db = openDb(join(t.dir, "t.db"));
  const evDir = join(t.dir, "evidence");
  const prev = cleanup;
  cleanup = () => { db.close(); prev(); };
  return { db, store: new EvidenceStore(db, evDir, SUBKEYS, clock), clock, dir: t.dir, evDir };
}

const MARKER = "SYNTHETIC_MARKER_0xC0FFEE";
const put = (store: EvidenceStore, clock: FakeClock, body: Uint8Array, endpoint = "/onchain/x") =>
  store.put({ provider: "key", endpoint, params: { a: "1" }, status: 200, headers: { "cache-control": "max-age=30", "x-cg-pro-api-key": "never-kept" }, body, fetchedAtMs: clock.nowMs(), creditCost: 1 }, writeFileAtomic);

describe("evidence store", () => {
  it("uses WAL and synchronous=FULL", () => {
    const { db } = setup();
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
  });

  it("encrypts at rest, names files by HMAC (not sha256), keeps no request headers, round-trips", () => {
    const { store, clock, evDir } = setup();
    const body = enc({ marker: MARKER, v: "0.00256" });
    const s = put(store, clock, body);
    const files = readdirSync(evDir);
    expect(files).toEqual([`${s.bodyMac}.json.gz.enc`]);
    expect(s.bodyMac).not.toBe(createHash("sha256").update(body).digest("hex"));
    const raw = readFileSync(join(evDir, files[0]!));
    expect(raw.includes(Buffer.from(MARKER))).toBe(false);
    const row = store.row(s.fetchId)!;
    expect(row.headers_json).not.toContain("never-kept");
    expect(Buffer.from(store.readBody(row)).equals(Buffer.from(body))).toBe(true);
  });

  it("detects tampering", () => {
    const { store, clock, evDir } = setup();
    const s = put(store, clock, enc({ marker: MARKER }));
    const p = join(evDir, `${s.bodyMac}.json.gz.enc`);
    const b = readFileSync(p);
    b[20] = (b[20] ?? 0) ^ 0xff;
    writeFileSync(p, b);
    expect(() => store.readBody(store.row(s.fetchId)!)).toThrow(EvidenceIntegrityError);
  });

  it("stores one file per distinct body and leaves no temp files", () => {
    const { store, clock, evDir } = setup();
    const body = enc({ same: true });
    const a = put(store, clock, body);
    const b = put(store, clock, body);
    expect(a.bodyMac).toBe(b.bodyMac);
    expect(a.fetchId).not.toBe(b.fetchId);
    expect(readdirSync(evDir)).toHaveLength(1);
  });
});

describe("purge job", () => {
  it("keeps payloads younger than 24 h and deletes older ones, keeping metadata rows", () => {
    const { store, clock, evDir } = setup();
    const old = put(store, clock, enc({ n: 1 }));
    clock.advance(2 * H);
    const fresh = put(store, clock, enc({ n: 2 }));
    clock.advance(23 * H); // old is 25 h, fresh is 23 h
    const r = store.purge();
    expect(r).toEqual({ filesDeleted: 1, rowsMarked: 1 });
    expect(existsSync(join(evDir, `${old.bodyMac}.json.gz.enc`))).toBe(false);
    expect(existsSync(join(evDir, `${fresh.bodyMac}.json.gz.enc`))).toBe(true);
    expect(store.row(old.fetchId)!.purged_at_ms).toBe(clock.nowMs());
    expect(() => store.readBody(store.row(old.fetchId)!)).toThrow(EvidenceIntegrityError);
    clock.advance(2 * H);
    expect(store.purge().filesDeleted).toBe(1);
    expect(readdirSync(evDir)).toHaveLength(0);
  });

  it("a refetch of the same body within 24 h keeps the payload (the cache was refreshed)", () => {
    const { store, clock, evDir } = setup();
    const body = enc({ n: 3 });
    put(store, clock, body);
    clock.advance(20 * H);
    put(store, clock, body);
    clock.advance(5 * H); // first fetch 25 h old, refetch 5 h old
    expect(store.purge().filesDeleted).toBe(0);
    expect(readdirSync(evDir)).toHaveLength(1);
  });

  it("removes orphaned payloads and temp files left by a crash", () => {
    const { store, evDir } = setup();
    writeFileSync(join(evDir, `${"ab".repeat(32)}.json.gz.enc`), "x");
    writeFileSync(join(evDir, ".something.json.gz.enc.123.tmp"), "x");
    expect(store.purge().filesDeleted).toBe(2);
  });

  it("purge --all deletes every payload now", () => {
    const { store, clock, evDir } = setup();
    put(store, clock, enc({ n: 4 }));
    put(store, clock, enc({ n: 5 }));
    expect(store.purgeAll()).toEqual({ filesDeleted: 2, rowsMarked: 2 });
    expect(readdirSync(evDir)).toHaveLength(0);
  });
});

describe("purge over every store (README: the probe store is under the same purge)", () => {
  it("pnpm purge's purgeStores clears payloads older than 24 h in data/, data/probe/ and data/live/; --all clears everything", () => {
    const t = tempDir();
    try {
      const clock = new FakeClock(T0);
      const cfg: DataConfig = { provider: "replay", coingeckoApiKey: undefined, rpmBudget: 100, ledgerKey: new Uint8Array(32), subKeys: SUBKEYS, publishEvidenceHashes: false, dataDir: t.dir, secrets: [] };
      const log = pino({ level: "silent" });
      const seed = (dir: string): void => {
        const rt = openRuntime({ ...cfg, dataDir: dir }, log, { clock });
        try {
          put(rt.store, clock, enc({ store: dir, n: "old" }));
        } finally {
          rt.close();
        }
      };
      // Only data/ exists at first: the probe store is skipped, not created.
      seed(t.dir);
      expect(storeDirs(t.dir).map((s) => s.name)).toEqual(["data"]);
      seed(join(t.dir, "probe"));
      expect(storeDirs(t.dir).map((s) => s.name)).toEqual(["data", "data/probe"]);
      seed(join(t.dir, "live"));
      expect(storeDirs(t.dir).map((s) => s.name)).toEqual(["data", "data/probe", "data/live"]);
      seed(join(t.dir, "rehearsal"));
      expect(storeDirs(t.dir).map((s) => s.name)).toEqual(["data", "data/probe", "data/live", "data/rehearsal"]);
      clock.advance(25 * H);
      for (const dir of [t.dir, join(t.dir, "probe"), join(t.dir, "live"), join(t.dir, "rehearsal")]) {
        const rt = openRuntime({ ...cfg, dataDir: dir }, log, { clock });
        put(rt.store, clock, enc({ store: dir, n: "fresh" }));
        rt.close();
      }
      const r = purgeStores(cfg, log, false, clock);
      expect(r.map((x) => [x.store, x.files_deleted, x.rows_marked_purged])).toEqual([["data", 1, 1], ["data/probe", 1, 1], ["data/live", 1, 1], ["data/rehearsal", 1, 1]]);
      expect(readdirSync(join(t.dir, "evidence"))).toHaveLength(1);
      expect(readdirSync(join(t.dir, "probe", "evidence"))).toHaveLength(1);
      const all = purgeStores(cfg, log, true, clock);
      expect(all.map((x) => [x.store, x.mode, x.files_deleted])).toEqual([["data", "all", 1], ["data/probe", "all", 1], ["data/live", "all", 1], ["data/rehearsal", "all", 1]]);
      expect(readdirSync(join(t.dir, "probe", "evidence"))).toHaveLength(0);
    } finally {
      t.cleanup();
    }
  });
});
