// Durable state of sealed calls (D78). One encrypted file per call holds the call's local state and
// its outbox rows. The directory is the worker's state: on Actions it is the checkout of the
// tick-state branch (public), which is why every file is AES-256-GCM encrypted with the LEDGER_KEY
// encryption sub-key: the call bytes hold p, which must stay secret until the reveal. The salt is
// never stored (docs/HASHING.md section 6). Writes are atomic (temp file, fsync, rename), so a
// SIGKILL leaves either the old or the new record, never a torn one.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { cacheName, utf8, type CallState, type SubKeys } from "@tailcall/core";
import { writeFileAtomic } from "@tailcall/data";

export type OutboxAction = "commit" | "reveal" | "resolve" | "unresolvable";
export type OutboxRowState = "pending" | "signed" | "sent" | "confirmed" | "failed";

export interface OutboxRow {
  /** Idempotency key: `<action>:<call_id>`. One row per action per call, ever. */
  readonly key: string;
  readonly action: OutboxAction;
  /** resolve: the outcome; unresolvable: the reason code. Our own values only. */
  readonly payload: { readonly outcome?: boolean; readonly reasonCode?: number };
  state: OutboxRowState;
  attempts: number;
  nextAtMs: number;
  sig?: string;
  wire?: string;
  lastValidBlockHeight?: string;
  error?: string;
}

export interface LiveRecord {
  readonly v: 1;
  readonly callId: string;
  /** Agent authority (the signing key) and the agent and call PDAs. */
  readonly authority: string;
  readonly agentPda: string;
  readonly callPda: string;
  readonly pool: string;
  readonly dex: string | null;
  readonly ruleId: number;
  readonly t0: number;
  readonly horizonTs: number;
  readonly pBps: number;
  readonly decidedAtMs: number;
  readonly callBytes: string;
  readonly commitment: string;
  /** "pipeline" (the agent) or "synthetic" (chaos runs, local validator only). */
  readonly source: "pipeline" | "synthetic";
  /** D80/D81: the answering model, the analyst's raw p, the B1 and K behind the sealed p. Secret until the reveal. */
  readonly model?: string;
  readonly rawPBps?: number;
  readonly b1Bps?: number;
  readonly calibrationKE4?: number;
  /** C2 (D83): the card's first-pass grounding and its final grounding when the call was sealed. */
  readonly firstPassGrounded?: boolean | null;
  readonly cardGrounded?: boolean | null;
  /** Mask of the gates that ran (the sealed gate_bits are the ones that passed); for the paid API. */
  readonly gatesRan?: number;
  state: CallState;
  reason?: string;
  outcome?: boolean;
  /** Resolution code kept until mark_unresolvable can be sent (horizon_ts + 6 h). */
  unresolvableCode?: string;
  resolveAttempts: number;
  resolveNextAtMs: number;
  outbox: OutboxRow[];
  history: { readonly atMs: number; readonly from: CallState; readonly event: string; readonly to: CallState }[];
  updatedAtMs: number;
}

const FILE_VERSION = 1;
const SUFFIX = ".call.enc";

export class LiveStoreError extends Error {
  override name = "LiveStoreError";
}

export class LiveStore {
  constructor(
    readonly dir: string,
    private readonly keys: SubKeys,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private name(callId: string): string {
    return cacheName(this.keys.cacheName, utf8(`tailcall/live/${callId}`));
  }

  private seal(name: string, body: Uint8Array): Uint8Array {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.keys.encryption, nonce);
    c.setAAD(utf8(`tailcall/live/v1/${name}`));
    const ct = Buffer.concat([c.update(body), c.final()]);
    return Buffer.concat([Buffer.from([FILE_VERSION]), nonce, ct, c.getAuthTag()]);
  }

  private open(name: string, file: Uint8Array): LiveRecord {
    const buf = Buffer.from(file);
    if (buf.length < 1 + 12 + 16 || buf[0] !== FILE_VERSION) throw new LiveStoreError("live record has an unknown format");
    const d = createDecipheriv("aes-256-gcm", this.keys.encryption, buf.subarray(1, 13));
    d.setAAD(utf8(`tailcall/live/v1/${name}`));
    d.setAuthTag(buf.subarray(buf.length - 16));
    let plain: Buffer;
    try {
      plain = Buffer.concat([d.update(buf.subarray(13, buf.length - 16)), d.final()]);
    } catch {
      throw new LiveStoreError("live record failed authentication (wrong LEDGER_KEY or a modified file)");
    }
    const r = JSON.parse(plain.toString("utf8")) as LiveRecord;
    if (r.v !== 1 || this.name(r.callId) !== name) throw new LiveStoreError("live record does not match its file name");
    return r;
  }

  put(r: LiveRecord): void {
    const name = this.name(r.callId);
    writeFileAtomic(join(this.dir, `${name}${SUFFIX}`), this.seal(name, utf8(JSON.stringify(r))));
  }

  get(callId: string): LiveRecord | null {
    const name = this.name(callId);
    const p = join(this.dir, `${name}${SUFFIX}`);
    return existsSync(p) ? this.open(name, readFileSync(p)) : null;
  }

  list(): LiveRecord[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(SUFFIX))
      .sort()
      .map((f) => this.open(f.slice(0, -SUFFIX.length), readFileSync(join(this.dir, f))));
  }
}

/**
 * One writer per state directory: a lock file holding the owner's pid. A lock left by a process
 * that no longer exists (SIGKILL) is taken over; a live owner makes the second worker refuse.
 */
export function acquireLock(path: string): () => void {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8"));
      let alive = false;
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive) throw new LiveStoreError(`another live worker (pid ${pid}) holds ${path}`);
      unlinkSync(path);
    }
  }
  throw new LiveStoreError(`could not take ${path}`);
}
