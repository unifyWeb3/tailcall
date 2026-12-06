// Rate limiting and failure handling. Coingecko returns no rate-limit headers and charges a
// credit for every request (errors included), so we pace ourselves and never retry in a loop.
import type { Clock, Rng } from "./clock.js";

/** Token bucket: `perMinute` tokens per minute, bursts up to `burst`. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly ratePerMs: number;

  constructor(
    perMinute: number,
    private readonly clock: Clock,
    private readonly burst: number = Math.max(1, Math.ceil(perMinute / 10)),
  ) {
    if (!(perMinute > 0)) throw new RangeError("perMinute must be positive");
    this.ratePerMs = perMinute / 60_000;
    this.tokens = this.burst;
    this.last = clock.nowMs();
  }

  private refill(): void {
    const now = this.clock.nowMs();
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) * this.ratePerMs);
    this.last = now;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.clock.sleep(Math.ceil((1 - this.tokens) / this.ratePerMs), signal);
    }
  }
}

export type BreakerState = "closed" | "open" | "half_open";

/** Opens after `threshold` consecutive failures; after `cooldownMs` lets one probe through. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private stateValue: BreakerState = "closed";
  private probeInFlight = false;

  constructor(
    private readonly clock: Clock,
    private readonly threshold = 5,
    private readonly cooldownMs = 60_000,
  ) {}

  get state(): BreakerState {
    if (this.stateValue === "open" && this.clock.nowMs() - this.openedAt >= this.cooldownMs) {
      this.stateValue = "half_open";
      this.probeInFlight = false;
    }
    return this.stateValue;
  }

  /** True if a request may be sent now. In half-open state only one probe is allowed. */
  tryAcquire(): boolean {
    const s = this.state;
    if (s === "closed") return true;
    if (s === "half_open" && !this.probeInFlight) {
      this.probeInFlight = true;
      return true;
    }
    return false;
  }

  onSuccess(): void {
    this.failures = 0;
    this.stateValue = "closed";
    this.probeInFlight = false;
  }

  onFailure(): void {
    this.failures++;
    if (this.stateValue === "half_open" || this.failures >= this.threshold) this.trip();
  }

  /** Opens the breaker now, whatever the count (a failed health probe, D69). */
  trip(): void {
    this.failures = Math.max(this.failures, this.threshold);
    this.stateValue = "open";
    this.openedAt = this.clock.nowMs();
    this.probeInFlight = false;
  }

  /** Serializable state, for a worker that runs one tick per process (D69). */
  snapshot(): BreakerSnapshot {
    const state = this.state;
    return { failures: this.failures, state, open_until_ms: state === "open" ? this.openedAt + this.cooldownMs : null };
  }

  /** Restores a snapshot. An open breaker whose cooldown has passed comes back half-open. */
  restore(s: BreakerSnapshot): void {
    this.failures = s.failures;
    this.probeInFlight = false;
    if (s.state === "closed") {
      this.stateValue = "closed";
      return;
    }
    // Half-open and open are both stored as "open until"; the getter turns it half-open once due.
    this.stateValue = "open";
    this.openedAt = (s.open_until_ms ?? this.clock.nowMs()) - this.cooldownMs;
  }
}

export interface BreakerSnapshot {
  readonly failures: number;
  readonly state: BreakerState;
  /** Unix ms when an open breaker turns half-open; null when not open. */
  readonly open_until_ms: number | null;
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date. Undefined if absent or unparsable. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - nowMs);
}

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 30_000;

/**
 * Delay before retry number `attempt` (0-based): full jitter over an exponential window, but
 * never shorter than a server-sent Retry-After.
 */
export function backoffMs(attempt: number, rng: Rng, retryAfterMs?: number): number {
  const window = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
  const jittered = Math.floor(rng() * window);
  return retryAfterMs === undefined ? Math.max(BACKOFF_BASE_MS / 4, jittered) : Math.max(retryAfterMs, jittered);
}

/** Identical in-flight requests share one call. */
export class Singleflight<T> {
  private readonly inflight = new Map<string, Promise<T>>();

  get size(): number {
    return this.inflight.size;
  }

  do(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}
