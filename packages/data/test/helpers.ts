// Test wiring: in-memory-free temp dirs, fake clock, fake provider. All payloads are synthetic.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { deriveSubKeys } from "@tailcall/core";
import {
  CircuitBreaker,
  CoingeckoClient,
  createLogger,
  CreditLedger,
  EvidenceStore,
  FakeClock,
  openDb,
  seededRng,
  writeFileAtomic,
  type DataProvider,
  type Db,
  type ProviderRequest,
  type RawResponse,
} from "../src/index.js";

export const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
export const SUBKEYS = deriveSubKeys(new Uint8Array(32).fill(5));
export const FAKE_KEY = "fake-test-key-not-a-real-key-0001";

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tailcall-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

export function response(status: number, body: unknown, headers: Record<string, string> = {}, at = T0): RawResponse {
  return { status, headers: { "content-type": "application/json", ...headers }, body: enc(body), fetchedAtMs: at };
}

/** Scripted provider: returns (or throws) the queued outcomes in order and records requests. */
export class ScriptedProvider implements DataProvider {
  readonly kind = "key" as const;
  readonly creditCost = 1;
  readonly requests: ProviderRequest[] = [];
  constructor(
    private readonly clock: FakeClock,
    private readonly script: ((req: ProviderRequest) => RawResponse | Error)[],
    private readonly delayMs = 0,
  ) {}
  async fetch(req: ProviderRequest): Promise<RawResponse> {
    this.requests.push(req);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const step = this.script[Math.min(this.requests.length - 1, this.script.length - 1)];
    if (!step) throw new Error("script empty");
    const out = step(req);
    if (out instanceof Error) throw out;
    return { ...out, fetchedAtMs: this.clock.nowMs() };
  }
}

export interface Harness {
  db: Db;
  store: EvidenceStore;
  credits: CreditLedger;
  clock: FakeClock;
  client: CoingeckoClient;
  logs: string[];
  cleanup: () => void;
}

export function harness(provider: (clock: FakeClock) => DataProvider, opts: { rpm?: number; maxRetries?: number; breaker?: (c: FakeClock) => CircuitBreaker } = {}): Harness {
  const { dir, cleanup } = tempDir();
  const clock = new FakeClock(T0);
  const db = openDb(join(dir, "t.db"));
  const store = new EvidenceStore(db, join(dir, "evidence"), SUBKEYS, clock);
  const credits = new CreditLedger(db, clock);
  const logs: string[] = [];
  const sink = new Writable({ write: (chunk: Buffer, _e, cb) => { logs.push(chunk.toString()); cb(); } });
  const log = createLogger([FAKE_KEY], sink, "debug");
  const client = new CoingeckoClient({
    provider: provider(clock),
    store,
    credits,
    clock,
    rng: seededRng(20261204),
    log,
    rpm: opts.rpm ?? 300,
    secrets: [FAKE_KEY],
    writeFile: writeFileAtomic,
    ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
    ...(opts.breaker ? { breaker: opts.breaker(clock) } : {}),
  });
  return { db, store, credits, clock, client, logs, cleanup: () => { db.close(); cleanup(); } };
}

/** Gives the credit ledger a /key reading so the headroom guard can pass. */
export function seedKeyStatus(h: Harness, remaining = 499_000): void {
  h.credits.saveKeyStatus({ fetchedAtMs: h.clock.nowMs(), plan: "Other", rpm: 500, monthlyCredit: 500_000, used: 500_000 - remaining, remaining });
}
