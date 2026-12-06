// SQLite scratch store (D2): WAL, synchronous=FULL, one writer. It is rebuilt each tick on
// Actions; the chain and ledger/ are the source of truth.
import Database from "better-sqlite3";

export type Db = Database.Database;

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE evidence (
     fetch_id      INTEGER PRIMARY KEY AUTOINCREMENT,
     evidence_id   TEXT    NOT NULL,
     body_mac      TEXT    NOT NULL,
     provider      TEXT    NOT NULL,
     endpoint      TEXT    NOT NULL,
     params_json   TEXT    NOT NULL,
     status        INTEGER NOT NULL,
     headers_json  TEXT    NOT NULL,
     fetched_at_ms INTEGER NOT NULL,
     credit_cost   INTEGER NOT NULL,
     valid         INTEGER,
     purged_at_ms  INTEGER
   );
   CREATE INDEX evidence_mac ON evidence(body_mac);
   CREATE INDEX evidence_lookup ON evidence(provider, endpoint, params_json, fetched_at_ms);
   CREATE TABLE credit_log (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     at_ms      INTEGER NOT NULL,
     provider   TEXT    NOT NULL,
     endpoint   TEXT    NOT NULL,
     status     INTEGER,
     outcome    TEXT    NOT NULL,
     credits    INTEGER NOT NULL
   );
   CREATE INDEX credit_at ON credit_log(at_ms);
   CREATE TABLE key_status (
     id                 INTEGER PRIMARY KEY CHECK (id = 1),
     fetched_at_ms      INTEGER NOT NULL,
     plan               TEXT    NOT NULL,
     rpm                INTEGER NOT NULL,
     monthly_credit     INTEGER NOT NULL,
     used               INTEGER NOT NULL,
     remaining          INTEGER NOT NULL
   );`,
  // M2: agent and shadow runner. card_json, request_json and content hold Coingecko-derived values,
  // so purgeDerived() nulls them after 24 h like the payload files; the other columns stay.
  `CREATE TABLE cards (
     card_id       INTEGER PRIMARY KEY AUTOINCREMENT,
     pool          TEXT    NOT NULL,
     dex           TEXT,
     created_at_ms INTEGER NOT NULL,
     mode          TEXT    NOT NULL,
     card_json     TEXT,
     purged_at_ms  INTEGER
   );
   CREATE TABLE llm_log (
     id                INTEGER PRIMARY KEY AUTOINCREMENT,
     at_ms             INTEGER NOT NULL,
     purpose           TEXT    NOT NULL,
     model             TEXT    NOT NULL,
     mode              TEXT    NOT NULL,
     http_status       INTEGER,
     error             TEXT,
     latency_ms        INTEGER NOT NULL,
     prompt_tokens     INTEGER,
     completion_tokens INTEGER,
     request_json      TEXT,
     content           TEXT,
     purged_at_ms      INTEGER
   );
   CREATE TABLE shadow_calls (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     pool          TEXT    NOT NULL,
     dex           TEXT,
     rule_id       INTEGER NOT NULL,
     decided_at    INTEGER NOT NULL,
     t0            INTEGER NOT NULL,
     horizon_ts    INTEGER NOT NULL,
     p_bps         INTEGER NOT NULL,
     gate_bits     INTEGER NOT NULL,
     lp_dex_listed INTEGER,
     card_id       INTEGER,
     status        TEXT    NOT NULL DEFAULT 'OPEN',
     outcome       INTEGER,
     code          TEXT,
     resolved_at   INTEGER,
     attempts      INTEGER NOT NULL DEFAULT 0,
     last_error    TEXT,
     UNIQUE (pool, rule_id, t0)
   );
   CREATE INDEX shadow_open ON shadow_calls(status, horizon_ts);
   CREATE TABLE lp_events_seen (
     dex       TEXT NOT NULL,
     pool      TEXT NOT NULL,
     event_key TEXT NOT NULL,
     kind      TEXT NOT NULL,
     PRIMARY KEY (pool, event_key)
   );
   CREATE TABLE abstentions (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     at_ms     INTEGER NOT NULL,
     stage     TEXT    NOT NULL,
     reason    TEXT    NOT NULL
   );
   CREATE TABLE heartbeat (
     id        INTEGER PRIMARY KEY CHECK (id = 1),
     at_ms     INTEGER NOT NULL,
     mode      TEXT    NOT NULL,
     tick      INTEGER NOT NULL
   );`,
  // M2 shadow runner: watchlist of scouted pools and per-DEX LP event counts. Watchlist rows and
  // LP event keys are Coingecko-derived and deleted after 24 h; the counts are aggregates.
  `ALTER TABLE lp_events_seen ADD COLUMN seen_at_ms INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE cards ADD COLUMN status TEXT;
   CREATE TABLE watchlist (
     pool            TEXT    PRIMARY KEY,
     base_token      TEXT    NOT NULL,
     dex             TEXT,
     source          TEXT    NOT NULL,
     created_at_ms   INTEGER NOT NULL,
     first_seen_ms   INTEGER NOT NULL,
     last_checked_ms INTEGER
   );
   CREATE TABLE lp_dex_counts (
     dex            TEXT    PRIMARY KEY,
     pools_checked  INTEGER NOT NULL DEFAULT 0,
     add_events     INTEGER NOT NULL DEFAULT 0,
     remove_events  INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE shadow_meta (
     k TEXT PRIMARY KEY,
     v TEXT NOT NULL
   );`,
  // Analyst ensemble (D57): the passing runs' p per call and their spread (our own outputs), and
  // one row per tick with its wall time and candidate-order seed (task timing for Actions).
  `ALTER TABLE shadow_calls ADD COLUMN p_runs TEXT;
   ALTER TABLE shadow_calls ADD COLUMN spread_bps INTEGER;
   CREATE TABLE tick_log (
     tick        INTEGER PRIMARY KEY,
     started_ms  INTEGER NOT NULL,
     ended_ms    INTEGER NOT NULL,
     order_seed  INTEGER,
     analysed    INTEGER NOT NULL,
     calls       INTEGER NOT NULL
   );`,
  // Shadow bookkeeping (D62): calls made outside the shadow run proper (for example measurement
  // ticks with an overridden model) are marked source = 'dev' and left out of every shadow report.
  `ALTER TABLE shadow_calls ADD COLUMN source TEXT NOT NULL DEFAULT 'shadow';`,
  // Fallback chain (D68): the descriptor of the model that produced each call, and its sha256
  // (the call's model_id_hash). NULL for rows written before the chain existed.
  `ALTER TABLE shadow_calls ADD COLUMN model TEXT;
   ALTER TABLE shadow_calls ADD COLUMN model_id_hash TEXT;`,
  // Calibration (D70): the raw p before CALIBRATION_K and the B1 used, next to the sealed p_bps.
  // NULL raw_p_bps on older rows means raw = sealed (K was 1). Scout funnel (D71): aggregate counts
  // per tick of why pools did not become candidates. Counts only: no pool id, no Coingecko value.
  `ALTER TABLE shadow_calls ADD COLUMN raw_p_bps INTEGER;
   ALTER TABLE shadow_calls ADD COLUMN b1_bps INTEGER;
   CREATE TABLE funnel (
     tick INTEGER NOT NULL,
     at_ms INTEGER NOT NULL,
     key TEXT NOT NULL,
     n INTEGER NOT NULL,
     PRIMARY KEY (tick, key)
   );`,
  // Candidate-threshold grid (docs/PROPOSAL_RULE_THRESHOLDS.md): per resolved call, JSON of grid
  // value → outcome bit. Our own outcome bits only; no Coingecko value.
  `ALTER TABLE shadow_calls ADD COLUMN grid_outcomes TEXT;`,
];

/**
 * Nulls Coingecko-derived content (cards, LLM transcripts) older than `maxAgeMs`, and deletes
 * watchlist rows and LP event keys of that age. Aggregate counts and our own call rows stay.
 */
export function purgeDerived(db: Db, nowMs: number, maxAgeMs: number): { cards: number; llm: number } {
  const cutoff = nowMs - maxAgeMs;
  const cards = db.prepare(`UPDATE cards SET card_json = NULL, purged_at_ms = ? WHERE created_at_ms < ? AND purged_at_ms IS NULL`).run(nowMs, cutoff).changes;
  const llm = db.prepare(`UPDATE llm_log SET request_json = NULL, content = NULL, purged_at_ms = ? WHERE at_ms < ? AND purged_at_ms IS NULL`).run(nowMs, cutoff).changes;
  db.prepare(`DELETE FROM lp_events_seen WHERE seen_at_ms < ?`).run(cutoff);
  db.prepare(`DELETE FROM watchlist WHERE first_seen_ms < ?`).run(cutoff);
  return { cards, llm };
}

export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const version = db.pragma("user_version", { simple: true }) as number;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v] ?? "");
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}
