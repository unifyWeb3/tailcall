// Credit ledger in SQLite. Every request costs 1 credit on the key plan, including /key and
// error responses (research api-contract.md), so every attempt is recorded, even one that got
// no response (it may still have been charged).
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";

export interface KeyStatus {
  readonly fetchedAtMs: number;
  readonly plan: string;
  readonly rpm: number;
  readonly monthlyCredit: number;
  readonly used: number;
  readonly remaining: number;
}

/** Abstain when projected monthly headroom is under this share. */
export const HEADROOM_FLOOR = 0.2;
/** Poll /key at most this often. */
export const KEY_POLL_MIN_MS = 10 * 60 * 1000;

export class CreditLedger {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  record(provider: string, endpoint: string, status: number | null, outcome: string, credits: number): void {
    this.db
      .prepare(`INSERT INTO credit_log (at_ms, provider, endpoint, status, outcome, credits) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.clock.nowMs(), provider, endpoint, status, outcome, credits);
  }

  creditsSince(sinceMs: number): number {
    const r = this.db.prepare(`SELECT COALESCE(SUM(credits), 0) AS n FROM credit_log WHERE at_ms >= ?`).get(sinceMs) as { n: number };
    return r.n;
  }

  /** Credits used since the start of the current UTC day. */
  creditsToday(): number {
    const now = this.clock.nowMs();
    return this.creditsSince(now - (now % 86_400_000));
  }

  saveKeyStatus(s: KeyStatus): void {
    this.db
      .prepare(
        `INSERT INTO key_status (id, fetched_at_ms, plan, rpm, monthly_credit, used, remaining) VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET fetched_at_ms = excluded.fetched_at_ms, plan = excluded.plan, rpm = excluded.rpm,
           monthly_credit = excluded.monthly_credit, used = excluded.used, remaining = excluded.remaining`,
      )
      .run(s.fetchedAtMs, s.plan, s.rpm, s.monthlyCredit, s.used, s.remaining);
  }

  keyStatus(): KeyStatus | undefined {
    const r = this.db.prepare(`SELECT * FROM key_status WHERE id = 1`).get() as
      | { fetched_at_ms: number; plan: string; rpm: number; monthly_credit: number; used: number; remaining: number }
      | undefined;
    return r && { fetchedAtMs: r.fetched_at_ms, plan: r.plan, rpm: r.rpm, monthlyCredit: r.monthly_credit, used: r.used, remaining: r.remaining };
  }

  keyStatusStale(): boolean {
    const s = this.keyStatus();
    return s === undefined || this.clock.nowMs() - s.fetchedAtMs >= KEY_POLL_MIN_MS;
  }

  /**
   * Share of the monthly credit still available: the last /key reading minus what we spent
   * since. Undefined until /key has been read once (callers then fail closed).
   */
  headroom(): number | undefined {
    const s = this.keyStatus();
    if (!s || s.monthlyCredit <= 0) return undefined;
    const projected = s.remaining - this.creditsSince(s.fetchedAtMs + 1);
    return Math.max(0, projected) / s.monthlyCredit;
  }
}
