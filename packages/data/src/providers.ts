// DataProvider implementations. A provider only performs one HTTP exchange (or replays one);
// pacing, retries, budgets and evidence storage live in the client.
import type { ProviderKind } from "@tailcall/core";
import type { Clock } from "./clock.js";
import { DataError, ProviderDisabledError, ReplayMissError, TransportError } from "./errors.js";
import type { EvidenceStore } from "./evidenceStore.js";

export interface ProviderRequest {
  /** Endpoint template relative to /api/v3, e.g. "/onchain/networks/{network}/pools/{address}". */
  readonly endpoint: string;
  readonly params: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal | undefined;
}

export interface RawResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly fetchedAtMs: number;
}

export interface DataProvider {
  readonly kind: ProviderKind;
  /** Credits charged per request attempt (key plan: 1, including errors). */
  readonly creditCost: number;
  fetch(req: ProviderRequest): Promise<RawResponse>;
}

export type FetchFn = (url: string, init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export const PRO_BASE = "https://pro-api.coingecko.com/api/v3";
export const PUBLIC_BASE = "https://api.coingecko.com/api/v3";
export const GECKOTERMINAL_BASE = "https://api.geckoterminal.com/api/v2";
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Fills `{name}` path segments from params; the rest become a sorted query string. */
export function buildPath(endpoint: string, params: Readonly<Record<string, string>>): string {
  if (!endpoint.startsWith("/") || /[?#]/.test(endpoint)) throw new DataError(`bad endpoint template ${endpoint}`);
  const used = new Set<string>();
  const path = endpoint.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined || v === "") throw new DataError(`missing path param ${name} for ${endpoint}`);
    used.add(name);
    // Commas separate addresses in multi endpoints (pools/multi/{addresses}); keep them literal.
    return encodeURIComponent(v).replace(/%2C/g, ",");
  });
  const q = Object.keys(params)
    .filter((k) => !used.has(k))
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k] ?? "")}`)
    .join("&");
  return q ? `${path}?${q}` : path;
}

async function httpGet(fetchFn: FetchFn, url: string, headers: Record<string, string>, endpoint: string, clock: Clock, timeoutMs: number, signal?: AbortSignal): Promise<RawResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  let body: Uint8Array;
  try {
    res = await fetchFn(url, { method: "GET", headers, signal: combined });
    body = new Uint8Array(await res.arrayBuffer());
  } catch {
    // The underlying error is dropped on purpose: it can echo request details.
    throw new TransportError(endpoint, timeout.aborted ? "timeout" : signal?.aborted ? "aborted" : "network");
  }
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return { status: res.status, headers: out, body, fetchedAtMs: clock.nowMs() };
}

/** Pro API with the one Analyst key, sent only in the x-cg-pro-api-key header. */
export class KeyProvider implements DataProvider {
  readonly kind = "key" as const;
  readonly creditCost = 1;
  readonly #apiKey: string;

  constructor(
    apiKey: string,
    private readonly fetchFn: FetchFn,
    private readonly clock: Clock,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    if (apiKey.length < 8) throw new DataError("Coingecko API key is missing or too short");
    this.#apiKey = apiKey;
  }

  /** Keeps the key out of util.inspect and JSON.stringify of this object. */
  toJSON(): Record<string, string> {
    return { kind: this.kind };
  }

  fetch(req: ProviderRequest): Promise<RawResponse> {
    const url = `${PRO_BASE}${buildPath(req.endpoint, req.params)}`;
    return httpGet(this.fetchFn, url, { accept: "application/json", "x-cg-pro-api-key": this.#apiKey }, req.endpoint, this.clock, this.timeoutMs, req.signal);
  }
}

/**
 * No key: onchain paths go to GeckoTerminal (Coingecko's keyless `/onchain` returns 401),
 * everything else to the public API. About 5 calls per minute; no Analyst-only endpoints.
 */
export class KeylessProvider implements DataProvider {
  readonly kind = "keyless" as const;
  readonly creditCost = 0;

  constructor(
    private readonly fetchFn: FetchFn,
    private readonly clock: Clock,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  static url(endpoint: string, params: Readonly<Record<string, string>>): string {
    const path = buildPath(endpoint, params);
    return path.startsWith("/onchain/") ? `${GECKOTERMINAL_BASE}${path.slice("/onchain".length)}` : `${PUBLIC_BASE}${path}`;
  }

  fetch(req: ProviderRequest): Promise<RawResponse> {
    return httpGet(this.fetchFn, KeylessProvider.url(req.endpoint, req.params), { accept: "application/json" }, req.endpoint, this.clock, this.timeoutMs, req.signal);
  }
}

/**
 * Replays the latest stored response for an exact request from the private cache: no network,
 * deterministic. Only works inside the 24 h purge window.
 */
export class ReplayProvider implements DataProvider {
  readonly kind = "replay" as const;
  readonly creditCost = 0;

  constructor(
    private readonly store: EvidenceStore,
    private readonly from: ProviderKind = "key",
  ) {}

  async fetch(req: ProviderRequest): Promise<RawResponse> {
    const row = this.store.latest(this.from, req.endpoint, req.params);
    if (!row) throw new ReplayMissError(`no stored ${this.from} response for ${req.endpoint}`);
    return {
      status: row.status,
      headers: JSON.parse(row.headers_json) as Record<string, string>,
      body: this.store.readBody(row),
      fetchedAtMs: row.fetched_at_ms,
    };
  }
}

/** Outbound x402 (the agent paying Coingecko per call) is cut first and not built (D23). */
export class X402Provider implements DataProvider {
  readonly kind = "x402" as const;
  readonly creditCost = 0;

  fetch(_req: ProviderRequest): Promise<RawResponse> {
    return Promise.reject(new ProviderDisabledError("outbound x402 is disabled: mainnet-only and first on the cut list (DECISIONS D23)"));
  }
}
