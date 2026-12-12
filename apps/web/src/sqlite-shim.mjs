// The subset of better-sqlite3 that packages/data uses, on Node's built-in node:sqlite, so the
// bundled function needs no native module. Used only by scripts/build-web.mjs (esbuild alias).
import { DatabaseSync } from "node:sqlite";

export default class Database {
  constructor(path) {
    this.db = new DatabaseSync(path);
  }
  prepare(sql) {
    return this.db.prepare(sql);
  }
  exec(sql) {
    this.db.exec(sql);
    return this;
  }
  pragma(text, opts) {
    const rows = this.db.prepare(`PRAGMA ${text}`).all();
    if (opts && opts.simple) {
      const first = rows[0];
      return first === undefined ? undefined : Object.values(first)[0];
    }
    return rows;
  }
  transaction(fn) {
    return (...args) => {
      this.db.exec("BEGIN");
      try {
        const out = fn(...args);
        this.db.exec("COMMIT");
        return out;
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    };
  }
  close() {
    this.db.close();
  }
}
