// Private evidence cache (terms-safe, docs/TERMS.md): each response body is gzipped, encrypted
// with AES-256-GCM under the encryption sub-key of LEDGER_KEY, and stored at
// <dir>/<HMAC(cache_name_key, body)>.json.gz.enc. The SQLite row keeps metadata only (endpoint,
// params, status, time, credit cost, validity). Payload files are purged after 24 hours.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { cacheName, canonicalize, type ProviderKind, type SubKeys } from "@tailcall/core";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { EvidenceIntegrityError } from "./errors.js";

export const PAYLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FILE_VERSION = 1;
const SUFFIX = ".json.gz.enc";
/** Response headers worth keeping; never request headers. */
const KEPT_HEADERS = ["content-type", "cache-control", "date", "etag", "retry-after", "age"];

export interface PutInput {
  readonly provider: ProviderKind;
  readonly endpoint: string;
  readonly params: Readonly<Record<string, string>>;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly fetchedAtMs: number;
  readonly creditCost: number;
}

export interface StoredEvidence {
  readonly fetchId: number;
  readonly evidenceId: string;
  readonly bodyMac: string;
}

export interface EvidenceRow {
  readonly fetch_id: number;
  readonly evidence_id: string;
  readonly body_mac: string;
  readonly provider: string;
  readonly endpoint: string;
  readonly params_json: string;
  readonly status: number;
  readonly headers_json: string;
  readonly fetched_at_ms: number;
  readonly credit_cost: number;
  readonly valid: number | null;
  readonly purged_at_ms: number | null;
}

export interface PurgeResult {
  readonly filesDeleted: number;
  readonly rowsMarked: number;
}

function aad(mac: string): Buffer {
  return Buffer.from(`tailcall/v1/evidence|${mac}`, "utf8");
}

export class EvidenceStore {
  constructor(
    private readonly db: Db,
    private readonly dir: string,
    private readonly keys: Pick<SubKeys, "encryption" | "cacheName">,
    private readonly clock: Clock,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  static paramsJson(params: Readonly<Record<string, string>>): string {
    return canonicalize(params);
  }

  private path(mac: string): string {
    return join(this.dir, `${mac}${SUFFIX}`);
  }

  private seal(mac: string, body: Uint8Array): Uint8Array {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.keys.encryption, nonce);
    c.setAAD(aad(mac));
    const ct = Buffer.concat([c.update(gzipSync(body)), c.final()]);
    return Buffer.concat([Buffer.from([FILE_VERSION]), nonce, ct, c.getAuthTag()]);
  }

  private open(mac: string, file: Uint8Array): Uint8Array {
    const buf = Buffer.from(file);
    if (buf.length < 1 + 12 + 16 || buf[0] !== FILE_VERSION) throw new EvidenceIntegrityError("evidence file has an unknown format");
    const d = createDecipheriv("aes-256-gcm", this.keys.encryption, buf.subarray(1, 13));
    d.setAAD(aad(mac));
    d.setAuthTag(buf.subarray(buf.length - 16));
    try {
      return gunzipSync(Buffer.concat([d.update(buf.subarray(13, buf.length - 16)), d.final()]));
    } catch {
      throw new EvidenceIntegrityError("evidence file failed authentication");
    }
  }

  /** Writes the payload (once per distinct body) then the metadata row. */
  put(input: PutInput, writeFile: (path: string, data: Uint8Array) => void): StoredEvidence {
    const mac = cacheName(this.keys.cacheName, input.body);
    const p = this.path(mac);
    if (!existsSync(p)) writeFile(p, this.seal(mac, input.body));
    const headers: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = input.headers[h];
      if (v !== undefined) headers[h] = v;
    }
    const evidenceId = `ev_${mac.slice(0, 16)}`;
    const info = this.db
      .prepare(
        `INSERT INTO evidence (evidence_id, body_mac, provider, endpoint, params_json, status, headers_json, fetched_at_ms, credit_cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(evidenceId, mac, input.provider, input.endpoint, EvidenceStore.paramsJson(input.params), input.status, JSON.stringify(headers), input.fetchedAtMs, input.creditCost);
    return { fetchId: Number(info.lastInsertRowid), evidenceId, bodyMac: mac };
  }

  row(fetchId: number): EvidenceRow | undefined {
    return this.db.prepare(`SELECT * FROM evidence WHERE fetch_id = ?`).get(fetchId) as EvidenceRow | undefined;
  }

  /** Latest unpurged row for an exact request, used by ReplayProvider. */
  latest(provider: ProviderKind, endpoint: string, params: Readonly<Record<string, string>>): EvidenceRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM evidence WHERE provider = ? AND endpoint = ? AND params_json = ? AND purged_at_ms IS NULL
         ORDER BY fetched_at_ms DESC, fetch_id DESC LIMIT 1`,
      )
      .get(provider, endpoint, EvidenceStore.paramsJson(params)) as EvidenceRow | undefined;
  }

  readBody(row: EvidenceRow): Uint8Array {
    if (row.purged_at_ms !== null) throw new EvidenceIntegrityError(`evidence ${row.evidence_id} was purged`);
    return this.open(row.body_mac, readFileSync(this.path(row.body_mac)));
  }

  markValidity(fetchId: number, valid: boolean): void {
    this.db.prepare(`UPDATE evidence SET valid = ? WHERE fetch_id = ?`).run(valid ? 1 : 0, fetchId);
  }

  /**
   * Deletes every payload whose most recent fetch is older than `maxAgeMs` (default 24 h), and any
   * payload file no row references (left by a crash between file write and row insert). Rows
   * stay, marked purged. Single writer: never run concurrently with put().
   */
  purge(maxAgeMs: number = PAYLOAD_MAX_AGE_MS): PurgeResult {
    const now = this.clock.nowMs();
    const cutoff = now - maxAgeMs;
    const stale = this.db
      .prepare(`SELECT body_mac FROM evidence GROUP BY body_mac HAVING MAX(fetched_at_ms) < ? AND SUM(purged_at_ms IS NULL) > 0`)
      .all(cutoff) as { body_mac: string }[];
    const known = new Set((this.db.prepare(`SELECT DISTINCT body_mac FROM evidence`).all() as { body_mac: string }[]).map((r) => r.body_mac));
    let filesDeleted = 0;
    let rowsMarked = 0;
    const mark = this.db.prepare(`UPDATE evidence SET purged_at_ms = ? WHERE body_mac = ? AND purged_at_ms IS NULL`);
    for (const { body_mac } of stale) {
      if (this.unlinkIfExists(this.path(body_mac))) filesDeleted++;
      rowsMarked += mark.run(now, body_mac).changes;
    }
    for (const f of readdirSync(this.dir)) {
      const isTmp = f.startsWith(".") && f.endsWith(".tmp");
      const orphan = f.endsWith(SUFFIX) && !known.has(f.slice(0, -SUFFIX.length));
      if ((isTmp || orphan) && this.unlinkIfExists(join(this.dir, f))) filesDeleted++;
    }
    return { filesDeleted, rowsMarked };
  }

  /** `pnpm purge --all`: delete every payload now (user request or termination, TERMS 6.1). */
  purgeAll(): PurgeResult {
    let filesDeleted = 0;
    for (const f of readdirSync(this.dir)) if (this.unlinkIfExists(join(this.dir, f))) filesDeleted++;
    const rowsMarked = this.db.prepare(`UPDATE evidence SET purged_at_ms = ? WHERE purged_at_ms IS NULL`).run(this.clock.nowMs()).changes;
    return { filesDeleted, rowsMarked };
  }

  private unlinkIfExists(p: string): boolean {
    try {
      unlinkSync(p);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  }
}
