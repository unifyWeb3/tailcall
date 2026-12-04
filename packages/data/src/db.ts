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
];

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
