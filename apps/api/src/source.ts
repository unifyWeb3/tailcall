// What the API serves, read from the worker's state (D84): the encrypted live records (sealed calls,
// p secret until the reveal; needs LEDGER_KEY), the public call records and results.json in
// <state>/ledger, the worker's last-tick summary, and the scratch store's cards (Coingecko values,
// purged at 24 h) for the evidence drawer. Read-only: the API never writes the worker's state and
// never fetches from Coingecko.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { fromHex, parseCallBytes, RULE_SPECS, type OwnCall, type RuleId, type SubKeys, type UnresolvableCode } from "@tailcall/core";
import { readLedgerRecords, type LedgerRecord } from "@tailcall/chain";
import { LiveStore, type LiveRecord } from "../../worker/src/live/store.js";

const REASONS: Readonly<Record<number, UnresolvableCode>> = { 1: "GONE", 2: "API", 3: "INVALID", 4: "NO_DATA" };

/** Our own call plus the public chain references the UI links to (no Coingecko value). */
export interface ApiCall extends OwnCall {
  readonly agent_pda: string;
  readonly call_pda: string;
  readonly revealed: boolean;
  readonly canonical_call_bytes: string | null;
  readonly salt: string | null;
  readonly tx: { readonly commit: string | null; readonly reveal: string | null; readonly resolve: string | null; readonly unresolvable: string | null };
}

const LIVE_STATUS: Partial<Record<LiveRecord["state"], OwnCall["status"]>> = {
  COMMITTED: "SEALED",
  REVEAL_DUE: "SEALED",
  REVEALED: "REVEALED",
  RESOLVE_DUE: "REVEALED",
  RESOLVED: "RESOLVED",
  UNRESOLVABLE: "UNRESOLVABLE",
};
const LEDGER_STATUS: Readonly<Record<string, OwnCall["status"]>> = { Committed: "SEALED", Revealed: "REVEALED", Resolved: "RESOLVED", Unresolvable: "UNRESOLVABLE" };

function gateBitsOf(hex: string): number {
  return parseCallBytes(fromHex(hex)).gateBits;
}

function fromLive(r: LiveRecord): ApiCall | null {
  const status = LIVE_STATUS[r.state];
  if (!status) return null; // not on chain yet, or rejected: not public
  const sig = (a: string) => r.outbox.find((x) => x.action === a && x.state === "confirmed")?.sig ?? null;
  const passed = gateBitsOf(r.callBytes);
  return {
    call_id: r.callId,
    rule: RULE_SPECS[r.ruleId as RuleId].name,
    pool: r.pool,
    t0: r.t0,
    horizon_ts: r.horizonTs,
    p_bps: r.pBps,
    gates_ran: r.gatesRan ?? passed,
    gates_passed: passed,
    commitment: r.commitment,
    commit_signature: sig("commit"),
    status,
    outcome: status === "RESOLVED" && r.outcome !== undefined ? (r.outcome ? 1 : 0) : null,
    unresolvable_code: status === "UNRESOLVABLE" ? ((r.unresolvableCode as UnresolvableCode | undefined) ?? null) : null,
    agent_pda: r.agentPda,
    call_pda: r.callPda,
    revealed: status !== "SEALED",
    // The bytes and salt are public from the reveal on (they are in the reveal transaction).
    canonical_call_bytes: null,
    salt: null,
    tx: { commit: sig("commit"), reveal: sig("reveal"), resolve: sig("resolve"), unresolvable: sig("unresolvable") },
  };
}

interface LedgerRecordFull extends LedgerRecord {
  readonly reason_code?: number | null;
  readonly gates_ran?: number | null;
  readonly tx?: { commit: string | null; reveal: string | null; resolve: string | null; unresolvable: string | null };
}

function fromLedger(r: LedgerRecordFull): ApiCall {
  const status = LEDGER_STATUS[r.status] ?? "REVEALED";
  const passed = gateBitsOf(r.canonical_call_bytes);
  return {
    call_id: r.call_id,
    rule: RULE_SPECS[r.rule_id as RuleId].name,
    pool: r.pool,
    t0: r.t0,
    horizon_ts: r.horizon_ts,
    p_bps: r.p_bps,
    gates_ran: r.gates_ran ?? passed,
    gates_passed: passed,
    commitment: r.commitment,
    commit_signature: r.tx?.commit ?? null,
    status,
    outcome: status === "RESOLVED" && r.outcome !== null ? (r.outcome ? 1 : 0) : null,
    unresolvable_code: status === "UNRESOLVABLE" ? (REASONS[r.reason_code ?? 0] ?? null) : null,
    agent_pda: r.agent_pda,
    call_pda: r.call_pda,
    revealed: status !== "SEALED",
    canonical_call_bytes: r.canonical_call_bytes,
    salt: r.salt,
    tx: r.tx ?? { commit: null, reveal: null, resolve: null, unresolvable: null },
  };
}

export interface SourceOptions {
  /** The worker's state directory (tick-state checkout): live/ and ledger/. */
  readonly stateDir: string;
  /** The worker's scratch directory (last-tick.json, tailcall.db); optional. */
  readonly liveDir?: string;
  /** LEDGER_KEY sub-keys: without them only revealed calls (the public ledger) are served. */
  readonly subKeys?: SubKeys;
}

export class StateSource {
  constructor(readonly o: SourceOptions) {}

  calls(): ApiCall[] {
    const byId = new Map<string, ApiCall>();
    const liveDir = join(this.o.stateDir, "live");
    if (this.o.subKeys && existsSync(liveDir)) {
      for (const r of new LiveStore(liveDir, this.o.subKeys).list()) {
        const c = fromLive(r);
        if (c) byId.set(c.call_id, c);
      }
    }
    // The public record is authoritative for revealed calls (it carries the bytes and salt).
    for (const r of readLedgerRecords(join(this.o.stateDir, "ledger")) as LedgerRecordFull[]) {
      const prev = byId.get(r.call_id);
      const c = fromLedger(r);
      byId.set(r.call_id, prev && rank(prev.status) > rank(c.status) ? { ...c, status: prev.status, outcome: prev.outcome, unresolvable_code: prev.unresolvable_code, tx: prev.tx } : c);
    }
    return [...byId.values()].sort((a, b) => b.t0 - a.t0 || (BigInt(b.call_id) > BigInt(a.call_id) ? 1 : -1));
  }

  call(id: string): ApiCall | null {
    return this.calls().find((c) => c.call_id === id) ?? null;
  }

  results(): unknown {
    const p = join(this.o.stateDir, "ledger", "results.json");
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as unknown) : null;
  }

  /** The worker's last --once summary (our own counters only) and when it was written. */
  lastTick(): { at_ms: number; summary: unknown } | null {
    if (!this.o.liveDir) return null;
    const p = join(this.o.liveDir, "last-tick.json");
    if (!existsSync(p)) return null;
    return { at_ms: statSync(p).mtimeMs, summary: JSON.parse(readFileSync(p, "utf8")) as unknown };
  }

  /** Outbox rows not yet confirmed, from the encrypted records (counts only). */
  outboxDepth(): number | null {
    const liveDir = join(this.o.stateDir, "live");
    if (!this.o.subKeys || !existsSync(liveDir)) return null;
    return new LiveStore(liveDir, this.o.subKeys).list().reduce((n, r) => n + r.outbox.filter((x) => x.state !== "confirmed" && x.state !== "failed").length, 0);
  }

  /**
   * The card behind a call, while the scratch store still holds it (24 h): Coingecko values, for
   * display next to the attribution only. null when absent or purged.
   */
  card(c: ApiCall): Record<string, unknown> | null {
    if (!this.o.liveDir) return null;
    const dbPath = join(this.o.liveDir, "tailcall.db");
    if (!existsSync(dbPath)) return null;
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const ruleId = Object.entries(RULE_SPECS).find(([, s]) => s.name === c.rule)?.[0];
      const row = db
        .prepare(`SELECT cards.card_json AS j FROM shadow_calls JOIN cards ON cards.card_id = shadow_calls.card_id WHERE shadow_calls.pool = ? AND shadow_calls.rule_id = ? AND shadow_calls.t0 = ? AND shadow_calls.source = 'live' ORDER BY shadow_calls.id DESC LIMIT 1`)
        .get(c.pool, Number(ruleId), c.t0) as { j: string | null } | undefined;
      return row?.j ? (JSON.parse(row.j) as Record<string, unknown>) : null;
    } finally {
      db.close();
    }
  }

  /** Names of files in the live store, for a health line (no content). */
  liveFiles(): number {
    const liveDir = join(this.o.stateDir, "live");
    return existsSync(liveDir) ? readdirSync(liveDir).filter((f) => f.endsWith(".call.enc")).length : 0;
  }
}

function rank(s: OwnCall["status"]): number {
  return { SEALED: 0, REVEALED: 1, RESOLVED: 2, UNRESOLVABLE: 2 }[s];
}
