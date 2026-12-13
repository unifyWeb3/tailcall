// The one path to Coingecko: singleflight → credit budget → circuit breaker → token bucket →
// provider → credit record → evidence store. At most `maxRetries` retries (default 1, research
// client rule 3), each after a jittered backoff that honours Retry-After.
import { canonicalize } from "@tailcall/core";
import type { Logger } from "pino";
import type { Clock, Rng } from "./clock.js";
import { HEADROOM_FLOOR, type CreditLedger } from "./credits.js";
import { BudgetExceededError, CircuitOpenError, CreditHeadroomError, HttpStatusError, EndpointNotAllowedError, SecretInRequestError, TransportError } from "./errors.js";
import type { EvidenceStore, StoredEvidence } from "./evidenceStore.js";
import { backoffMs, CircuitBreaker, parseRetryAfter, Singleflight, TokenBucket } from "./limiter.js";
import type { DataProvider, RawResponse } from "./providers.js";

export interface ClientOptions {
  readonly provider: DataProvider;
  readonly store: EvidenceStore;
  readonly credits: CreditLedger;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly log: Logger;
  readonly rpm: number;
  /** Secret values that must never appear in a request's params. */
  readonly secrets: readonly string[];
  readonly writeFile: (path: string, data: Uint8Array) => void;
  readonly maxRetries?: number;
  readonly breaker?: CircuitBreaker;
}

export interface GetOptions {
  readonly signal?: AbortSignal;
  /** Skip the headroom guard: only for /key, which is how headroom is measured. */
  readonly headroomExempt?: boolean;
}

export interface EvidenceResponse extends RawResponse, StoredEvidence {
  readonly endpoint: string;
  readonly params: Readonly<Record<string, string>>;
  readonly creditCost: number;
  readonly attempts: number;
}

const isRetryable = (status: number): boolean => status === 429 || status >= 500;

export class CoingeckoClient {
  private readonly bucket: TokenBucket;
  readonly breaker: CircuitBreaker;
  private readonly flight = new Singleflight<EvidenceResponse>();
  private readonly maxRetries: number;
  private cycleBudget: number | undefined;
  private cycleSpent = 0;

  constructor(private readonly o: ClientOptions) {
    this.bucket = new TokenBucket(o.rpm, o.clock);
    this.breaker = o.breaker ?? new CircuitBreaker(o.clock);
    this.maxRetries = o.maxRetries ?? 1;
  }

  /** Starts a cycle (one worker tick) with a credit budget; requests beyond it are refused. */
  startCycle(budget: number): void {
    this.cycleBudget = budget;
    this.cycleSpent = 0;
  }

  get creditsThisCycle(): number {
    return this.cycleSpent;
  }

  get(endpoint: string, params: Readonly<Record<string, string>>, opts: GetOptions = {}): Promise<EvidenceResponse> {
    if (!endpointAllowed(endpoint)) return Promise.reject(new EndpointNotAllowedError(`${endpoint.slice(0, 80)} is not an allowed endpoint; request refused`));
    for (const [k, v] of Object.entries(params)) {
      for (const s of this.o.secrets) {
        if (s.length >= 8 && (v.includes(s) || k.includes(s))) {
          return Promise.reject(new SecretInRequestError(`a secret value appeared in the params of ${endpoint}; request refused`));
        }
      }
    }
    const key = `${this.o.provider.kind} ${endpoint} ${canonicalize(params)}`;
    return this.flight.do(key, () => this.run(endpoint, params, opts));
  }

  private preflight(endpoint: string, opts: GetOptions): void {
    const cost = this.o.provider.creditCost;
    if (cost === 0) return;
    if (this.cycleBudget !== undefined && this.cycleSpent + cost > this.cycleBudget) {
      throw new BudgetExceededError(`cycle credit budget ${this.cycleBudget} reached before ${endpoint}`);
    }
    if (!opts.headroomExempt) {
      const h = this.o.credits.headroom();
      if (h === undefined) throw new CreditHeadroomError("monthly headroom unknown: read /key first");
      if (h < HEADROOM_FLOOR) throw new CreditHeadroomError(`monthly credit headroom ${(h * 100).toFixed(1)}% is under ${HEADROOM_FLOOR * 100}%: abstaining`);
    }
  }

  private spend(endpoint: string, status: number | null, outcome: string): void {
    const cost = this.o.provider.creditCost;
    this.o.credits.record(this.o.provider.kind, endpoint, status, outcome, cost);
    this.cycleSpent += cost;
  }

  private async run(endpoint: string, params: Readonly<Record<string, string>>, opts: GetOptions): Promise<EvidenceResponse> {
    const { provider, clock, log } = this.o;
    for (let attempt = 0; ; attempt++) {
      this.preflight(endpoint, opts);
      if (!this.breaker.tryAcquire()) throw new CircuitOpenError(`circuit open for ${provider.kind}; ${endpoint} not sent`);
      await this.bucket.acquire(opts.signal);

      let res: RawResponse;
      try {
        res = await provider.fetch({ endpoint, params, signal: opts.signal });
      } catch (e) {
        if (!(e instanceof TransportError)) throw e;
        this.spend(endpoint, null, e.kind);
        if (e.kind === "aborted") throw e;
        this.breaker.onFailure();
        log.warn({ endpoint, attempt, kind: e.kind }, "coingecko transport failure");
        if (attempt >= this.maxRetries) throw e;
        await clock.sleep(backoffMs(attempt, this.o.rng), opts.signal);
        continue;
      }

      this.spend(endpoint, res.status, "response");
      if (isRetryable(res.status)) {
        this.breaker.onFailure();
        const retryAfterMs = parseRetryAfter(res.headers["retry-after"], clock.nowMs());
        log.warn({ endpoint, attempt, status: res.status, retryAfterMs }, "coingecko retryable status");
        if (attempt >= this.maxRetries) throw new HttpStatusError(res.status, endpoint);
        await clock.sleep(backoffMs(attempt, this.o.rng, retryAfterMs), opts.signal);
        continue;
      }
      this.breaker.onSuccess();

      const stored = this.o.store.put(
        { provider: provider.kind, endpoint, params, status: res.status, headers: res.headers, body: res.body, fetchedAtMs: res.fetchedAtMs, creditCost: provider.creditCost },
        this.o.writeFile,
      );
      log.info({ endpoint, status: res.status, fetchId: stored.fetchId, attempts: attempt + 1, credits: provider.creditCost }, "coingecko response stored");
      return { ...res, ...stored, endpoint, params, creditCost: provider.creditCost * (attempt + 1), attempts: attempt + 1 };
    }
  }
}

/** The only CoinGecko endpoints this project calls: Solana on-chain data and our own /key usage. */
export const ALLOWED_ENDPOINT_PREFIX = "/onchain/networks/solana/";
/** The one endpoint outside the prefix: CoinGecko's token price by contract address, Solana only (the trade price check). */
export const SIMPLE_TOKEN_PRICE_ENDPOINT = "/onchain/simple/networks/solana/token_price/{addresses}";
export function endpointAllowed(endpoint: string): boolean {
  return endpoint === "/key" || endpoint === SIMPLE_TOKEN_PRICE_ENDPOINT || (endpoint.startsWith(ALLOWED_ENDPOINT_PREFIX) && !endpoint.includes(".."));
}
