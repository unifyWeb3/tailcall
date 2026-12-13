// Live engine (build prompt section 9; D78): seals calls, drains the outbox to the chain, and
// reconciles local state with chain truth. Every state change goes through `transition` from
// @tailcall/core, and the chain always wins: local state is only ever moved toward what the
// program's accounts show, never the reverse.
//
// Crash points (FAILPOINT, scripts/chaos.sh): after_store (record with its pending commit row on
// disk), after_sign (signed transaction on disk, not sent), after_send (on the wire, local still
// says signed), after_confirm (confirmed on chain, local still says sent). Recovery from each is the
// same code path: read the chain before any retry.
import { address, getAddressDecoder, getAddressEncoder, type Address, type TransactionSigner } from "@solana/kit";
import {
  agentPda as deriveAgentPda, callPda as deriveCallPda, commitCallIx, decodeAgent, decodeCall, initAgentIx, markUnresolvableIx,
  programErrorOf, resolveCallIx, revealCallIx, seal, SendRefusedError, type CallAccount, type ChainPort, type ProgramErrorName,
} from "@tailcall/chain";
import {
  deriveSalt, fromHex, pathTo, RULE_SPECS, TERMINAL_STATES, toHex, transition, UNRESOLVABLE_REASON_CODES,
  type CallEvent, type CallState, type ChainCallStatus, type RuleId,
} from "@tailcall/core";
import { writeFileAtomic, type Clock } from "@tailcall/data";
import { b1FromCounts } from "@tailcall/agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import type { ResolveTarget } from "../resolver.js";
import type { Failpoint } from "./failpoint.js";
import type { LiveRecord, LiveStore, OutboxAction, OutboxRow } from "./store.js";

/** A state the code cannot explain: the --once tick exits non-zero, the daemon stops loudly. */
export class InvariantError extends Error {
  override name = "InvariantError";
}

/** Commit is not attempted unless chain time is at least this far before t0 (D28 margin). */
export const COMMIT_MIN_LEAD_SECS = 20n;
/** D28: evidence must be fetched within 120 s before the commit is sent. */
export const EVIDENCE_MAX_AGE_MS = 120_000;
/** Same as the shadow resolver: first attempt after horizon + 600 s; Unresolvable after 6 h. */
export const RESOLVE_DELAY_SECS = 600;
export const RESOLVE_GRACE_SECS = 6 * 3600;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

export type ResolveAttempt =
  | { readonly kind: "resolved"; readonly outcome: boolean }
  | { readonly kind: "unresolvable"; readonly code: keyof typeof UNRESOLVABLE_REASON_CODES }
  | { readonly kind: "retry"; readonly failure: "API" | "INVALID"; readonly why: string };


export interface Admission {
  readonly pool: string;
  readonly dex: string | null;
  readonly ruleId: number;
  readonly pBps: number;
  readonly t0: number;
  readonly horizonTs: number;
  readonly decidedAtMs: number;
  readonly modelIdHash: string;
  readonly gateBits: number;
  /** Claim template ids (D80); empty for synthetic calls. */
  readonly claimIds: readonly number[];
  readonly source: LiveRecord["source"];
  readonly model?: string;
  readonly rawPBps?: number;
  readonly b1Bps?: number;
  readonly calibrationKE4?: number;
  readonly firstPassGrounded?: boolean | null;
  readonly cardGrounded?: boolean | null;
  readonly gatesRan?: number;
}

export interface EngineDeps {
  readonly chain: ChainPort;
  readonly store: LiveStore;
  readonly agent: TransactionSigner;
  readonly resolver: TransactionSigner;
  readonly saltKey: Uint8Array;
  readonly clock: Clock;
  readonly log: Logger;
  readonly failpoint: (f: Failpoint) => void;
  /** Rule resolution from Coingecko (pipeline calls only). */
  readonly resolve: (t: ResolveTarget, signal?: AbortSignal) => Promise<ResolveAttempt>;
  /** Public call records (our own fields) are written here after the reveal. */
  readonly ledgerDir?: string;
  readonly pollMs?: number;
}

export interface EngineStats {
  admitted: number;
  rejected: number;
  committed: number;
  revealed: number;
  resolved: number;
  unresolvable: number;
  reconciled: number;
}

const CHAIN_RANK: Record<ChainCallStatus, number> = { absent: 0, Committed: 1, Revealed: 2, Resolved: 3, Unresolvable: 3 };
const ROW_SATISFIED_AT: Record<OutboxAction, ChainCallStatus[]> = {
  commit: ["Committed", "Revealed", "Resolved", "Unresolvable"],
  reveal: ["Revealed", "Resolved", "Unresolvable"],
  resolve: ["Resolved"],
  unresolvable: ["Unresolvable"],
};
const CONFIRM_EVENT: Record<OutboxAction, CallEvent> = { commit: "confirm_commit", reveal: "confirm_reveal", resolve: "confirm_resolve", unresolvable: "confirm_unresolvable" };

export class LiveEngine {
  readonly stats: EngineStats = { admitted: 0, rejected: 0, committed: 0, revealed: 0, resolved: 0, unresolvable: 0, reconciled: 0 };

  private constructor(
    private readonly d: EngineDeps,
    readonly agentPda: Address,
  ) {}

  static async create(d: EngineDeps): Promise<LiveEngine> {
    return new LiveEngine(d, await deriveAgentPda(d.agent.address));
  }

  private now(): number {
    return this.d.clock.nowMs();
  }

  private move(r: LiveRecord, event: CallEvent): void {
    const from = r.state;
    r.state = transition(from, event);
    r.history.push({ atMs: this.now(), from, event, to: r.state });
    r.updatedAtMs = this.now();
  }

  private reject(r: LiveRecord, why: string): void {
    this.move(r, "reject");
    r.reason = why;
    for (const row of r.outbox) if (row.state !== "confirmed") row.state = "failed";
    this.d.store.put(r);
    this.stats.rejected++;
    this.d.log.warn({ callId: r.callId, why }, "call rejected (never sealed on chain)");
  }

  /** Creates the agent account if missing; refuses if it names another resolver. */
  async ensureAgent(name: string, signal?: AbortSignal): Promise<void> {
    const data = await this.d.chain.account(this.agentPda, signal);
    if (data) {
      const a = decodeAgent(data);
      if (a.resolver !== this.d.resolver.address) throw new InvariantError("the agent account names a different resolver than RESOLVER key");
      return;
    }
    const tx = await this.d.chain.sign(this.d.agent, initAgentIx(this.d.agent, this.agentPda, name, this.d.resolver.address), signal);
    await this.d.chain.send(tx.wire, signal);
    const st = await this.waitFor(tx.sig, BigInt(tx.lastValidBlockHeight), signal);
    if (st !== "confirmed" && !(await this.d.chain.account(this.agentPda, signal))) throw new InvariantError(`init_agent did not land (${st})`);
    this.d.log.info({ agent: this.agentPda, sig: tx.sig }, "agent account created");
  }

  /**
   * B1 per rule for calibration at a decision now (D81): the YES share among this agent's calls of
   * the rule resolved on chain so far (`final_ts` ≤ chain time), clamped to [100, 9900]; 5000 when
   * there are none. Read from the Call accounts, not local records: the chain is the ledger.
   */
  async b1Table(signal?: AbortSignal): Promise<Readonly<Record<number, number>>> {
    const chainNow = await this.d.chain.chainTime(signal);
    const counts = new Map<number, { n: number; yes: number }>();
    for (const data of await this.d.chain.agentCallAccounts(this.agentPda, signal)) {
      const c = decodeCall(data);
      if (c.agent !== this.agentPda || c.status !== "Resolved" || c.outcome === null || c.finalTs > chainNow) continue;
      const k = counts.get(c.ruleId) ?? { n: 0, yes: 0 };
      k.n++;
      if (c.outcome) k.yes++;
      counts.set(c.ruleId, k);
    }
    return Object.fromEntries(Object.keys(RULE_SPECS).map((id) => [Number(id), b1FromCounts(counts.get(Number(id))?.n ?? 0, counts.get(Number(id))?.yes ?? 0)]));
  }

  all(): LiveRecord[] {
    return this.d.store.list();
  }

  open(): LiveRecord[] {
    return this.d.store.list().filter((r) => !TERMINAL_STATES.includes(r.state));
  }

  /** Any record for this pool, terminal or not (synthetic chaos calls: one per pool, ever). */
  everHad(pool: string): boolean {
    return this.d.store.list().some((r) => r.pool === pool);
  }

  hasOpen(pool: string, ruleId: number): boolean {
    return this.open().some((r) => r.pool === pool && r.ruleId === ruleId);
  }

  /** DRAFT → VERIFIED → SEALING (stored), then the commit is drained at once. */
  async admit(a: Admission, signal?: AbortSignal): Promise<LiveRecord | null> {
    if (this.hasOpen(a.pool, a.ruleId)) return null;
    const ruleId = a.ruleId as RuleId;
    const spec = RULE_SPECS[ruleId];
    if (!spec) throw new InvariantError(`unknown rule id ${a.ruleId}`);
    const call = {
      ruleId,
      pool: new Uint8Array(getAddressEncoder().encode(address(a.pool))),
      t0: BigInt(a.t0),
      horizonTs: BigInt(a.horizonTs),
      pBps: a.pBps,
      thresholdParam: spec.thresholdParam,
      modelIdHash: fromHex(a.modelIdHash),
      gateBits: a.gateBits,
      claimIds: [...a.claimIds],
    };
    const s = seal(this.d.agent.address, call, this.d.saltKey);
    const r: LiveRecord = {
      v: 1,
      callId: s.callId.toString(),
      authority: this.d.agent.address,
      agentPda: this.agentPda,
      callPda: await deriveCallPda(this.agentPda, s.callId),
      pool: a.pool,
      dex: a.dex,
      ruleId: a.ruleId,
      t0: a.t0,
      horizonTs: a.horizonTs,
      pBps: a.pBps,
      decidedAtMs: a.decidedAtMs,
      callBytes: toHex(s.callBytes),
      commitment: toHex(s.commitment),
      source: a.source,
      ...(a.model !== undefined ? { model: a.model } : {}),
      ...(a.rawPBps !== undefined ? { rawPBps: a.rawPBps } : {}),
      ...(a.b1Bps !== undefined ? { b1Bps: a.b1Bps } : {}),
      ...(a.calibrationKE4 !== undefined ? { calibrationKE4: a.calibrationKE4 } : {}),
      ...(a.firstPassGrounded !== undefined ? { firstPassGrounded: a.firstPassGrounded } : {}),
      ...(a.cardGrounded !== undefined ? { cardGrounded: a.cardGrounded } : {}),
      ...(a.gatesRan !== undefined ? { gatesRan: a.gatesRan } : {}),
      state: "DRAFT",
      resolveAttempts: 0,
      resolveNextAtMs: 0,
      outbox: [],
      history: [],
      updatedAtMs: this.now(),
    };
    if (this.d.store.get(r.callId)) throw new InvariantError(`call ${r.callId} already has a record`);
    this.stats.admitted++;
    // Verify: D28 timing on chain time, evidence freshness on the decision clock.
    const chainNow = await this.d.chain.chainTime(signal);
    const ageMs = this.now() - a.decidedAtMs;
    let why: string | null = null;
    if (chainNow + COMMIT_MIN_LEAD_SECS > call.t0) why = `chain time ${chainNow} is too close to t0 ${call.t0}`;
    else if (call.t0 - chainNow > 900n) why = "t0 more than 900 s ahead";
    else if (ageMs > EVIDENCE_MAX_AGE_MS) why = `evidence ${Math.round(ageMs / 1000)} s old`;
    if (why) {
      this.reject(r, why);
      return r;
    }
    this.move(r, "verify");
    this.move(r, "seal");
    r.outbox.push(this.row("commit", r, {}));
    this.d.store.put(r);
    this.d.failpoint("after_store");
    await this.drainRecord(r, signal);
    return r;
  }

  private row(action: OutboxAction, r: LiveRecord, payload: OutboxRow["payload"], nextAtMs = this.now()): OutboxRow {
    return { key: `${action}:${r.callId}`, action, payload, state: "pending", attempts: 0, nextAtMs };
  }

  private async readCall(r: LiveRecord, signal?: AbortSignal): Promise<CallAccount | null> {
    const data = await this.d.chain.account(address(r.callPda), signal);
    if (!data) return null;
    const c = decodeCall(data);
    if (toHex(c.commitment) !== r.commitment) throw new InvariantError(`call ${r.callId}: the chain holds a different commitment`);
    return c;
  }

  /** Converges every open record to chain truth. Runs on boot and every 30 s in the daemon. */
  async reconcile(signal?: AbortSignal): Promise<void> {
    for (const r of this.open()) {
      if (signal?.aborted) return;
      // Chain time first, then the account: an absent account after t0 can no longer appear.
      // A transient RPC failure (a public endpoint answering 429) skips this record for this
      // pass instead of aborting the tick; an invariant breach still stops everything.
      let chainNow: bigint;
      let c: CallAccount | null;
      try {
        chainNow = await this.d.chain.chainTime(signal);
        c = await this.readCall(r, signal);
      } catch (e) {
        if (e instanceof InvariantError) throw e;
        this.d.log.warn({ callId: r.callId, err: e instanceof Error ? e.name : "error" }, "reconcile read failed; retry next pass");
        continue;
      }
      const status: ChainCallStatus = c ? c.status : "absent";
      let path: CallEvent[];
      try {
        path = pathTo(r.state, status);
      } catch (e) {
        throw new InvariantError(`call ${r.callId}: ${e instanceof Error ? e.message : "cannot reconcile"}`);
      }
      let changed = path.length > 0;
      for (const ev of path) this.move(r, ev);
      for (const row of r.outbox) {
        if (row.state !== "confirmed" && ROW_SATISFIED_AT[row.action].includes(status)) {
          row.state = "confirmed";
          changed = true;
        }
      }
      if (c?.status === "Resolved" && c.outcome !== null) r.outcome = c.outcome;
      if (!c && (r.state === "SEALING" || r.state === "SENT") && chainNow > BigInt(r.t0)) {
        // The program refuses any commit after t0 (D28): this call can never be sealed.
        this.reject(r, "commit missed t0");
        continue;
      }
      if (changed) {
        this.stats.reconciled++;
        this.d.store.put(r);
        this.d.log.info({ callId: r.callId, chain: status, local: r.state, events: path }, "reconciled to chain");
      }
      // Idempotent: also covers a confirm whose ledger read failed transiently.
      if (CHAIN_RANK[status] >= CHAIN_RANK.Revealed) this.writeLedger(r, c);
    }
  }

  /** Time-driven moves (reveal at horizon, resolution after the delay) and the outbox drain. */
  async advance(signal?: AbortSignal): Promise<void> {
    // Without chain time no time-driven move is safe, but the outbox drain still is.
    let chainNow: bigint | null;
    try {
      chainNow = await this.d.chain.chainTime(signal);
    } catch (e) {
      this.d.log.warn({ err: e instanceof Error ? e.name : "error" }, "chain time read failed; drain only this pass");
      chainNow = null;
    }
    const nowMs = this.now();
    for (const r of this.open()) {
      if (signal?.aborted) return;
      if (chainNow !== null && r.state === "COMMITTED" && chainNow >= BigInt(r.horizonTs)) {
        // Reveal when the window closes: p stays secret while the outcome is still forming.
        this.move(r, "reveal_due");
        r.outbox.push(this.row("reveal", r, {}));
        this.d.store.put(r);
      }
      if (r.state === "REVEALED" && r.source === "pipeline" && nowMs >= (r.horizonTs + RESOLVE_DELAY_SECS) * 1000 && nowMs >= r.resolveNextAtMs) {
        await this.tryResolve(r, nowMs, signal);
      }
    }
    await this.drain(signal);
  }

  private async tryResolve(r: LiveRecord, nowMs: number, signal?: AbortSignal): Promise<void> {
    let a: ResolveAttempt;
    try {
      a = await this.d.resolve({ pool: r.pool, dex: r.dex, rule_id: r.ruleId, t0: r.t0, horizon_ts: r.horizonTs, source: "live" }, signal);
    } catch (e) {
      if (signal?.aborted) return;
      a = { kind: "retry", failure: "API", why: e instanceof Error ? e.name : "error" };
    }
    const graceEndMs = (r.horizonTs + RESOLVE_GRACE_SECS) * 1000;
    if (a.kind === "retry" && nowMs <= graceEndMs) {
      r.resolveAttempts++;
      r.resolveNextAtMs = nowMs + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(r.resolveAttempts, 6));
      this.d.store.put(r);
      this.d.log.info({ callId: r.callId, why: `${a.failure}: ${a.why}` }, "resolution retry later");
      return;
    }
    this.move(r, "resolve_due");
    if (a.kind === "resolved") {
      r.outcome = a.outcome;
      r.outbox.push(this.row("resolve", r, { outcome: a.outcome }));
    } else {
      const code = a.kind === "retry" ? a.failure : a.code;
      r.unresolvableCode = code;
      // The program accepts mark_unresolvable only from horizon_ts + 6 h.
      r.outbox.push(this.row("unresolvable", r, { reasonCode: UNRESOLVABLE_REASON_CODES[code] }, Math.max(nowMs, graceEndMs + 1000)));
    }
    this.d.store.put(r);
  }

  /** The single sender: every due row of every open record, oldest first. */
  async drain(signal?: AbortSignal): Promise<void> {
    for (const r of this.open()) {
      if (signal?.aborted) return;
      await this.drainRecord(r, signal);
    }
  }

  private async drainRecord(r: LiveRecord, signal?: AbortSignal): Promise<void> {
    for (const row of r.outbox) {
      if (signal?.aborted) return;
      if (row.state === "confirmed" || row.state === "failed" || row.nextAtMs > this.now()) continue;
      await this.drainRow(r, row, signal);
      if (TERMINAL_STATES.includes(r.state)) return;
    }
  }

  private ixFor(r: LiveRecord, row: OutboxRow): { payer: TransactionSigner; ix: ReturnType<typeof commitCallIx> } {
    const callId = BigInt(r.callId);
    const callAddr = address(r.callPda);
    switch (row.action) {
      case "commit":
        return {
          payer: this.d.agent,
          // Terms-safe mode (D5): the evidence fields are zeros.
          ix: commitCallIx(this.d.agent, this.agentPda, callAddr, { callId, commitment: fromHex(r.commitment), evidenceRoot: new Uint8Array(32), evidenceCount: 0, ruleId: r.ruleId, horizonTs: BigInt(r.horizonTs) }),
        };
      case "reveal":
        // The salt is rederived from LEDGER_KEY, never stored (docs/HASHING.md section 6).
        return { payer: this.d.agent, ix: revealCallIx(this.d.agent, this.agentPda, callAddr, callId, fromHex(r.callBytes), deriveSalt(this.d.saltKey, callId), r.pBps) };
      case "resolve":
        if (row.payload.outcome === undefined) throw new InvariantError("resolve row without an outcome");
        return { payer: this.d.resolver, ix: resolveCallIx(this.d.resolver, this.agentPda, callAddr, callId, row.payload.outcome, new Uint8Array(32)) };
      case "unresolvable":
        if (row.payload.reasonCode === undefined) throw new InvariantError("unresolvable row without a reason code");
        return { payer: this.d.resolver, ix: markUnresolvableIx(this.d.resolver, this.agentPda, callAddr, callId, row.payload.reasonCode) };
    }
  }

  /** Chain read before a send. Transient RPC failure (429, timeout) backs the row off;
   * an invariant breach (the chain holds another commitment) still stops the tick. */
  private async satisfiedOrBackoff(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<boolean | null> {
    try {
      return await this.satisfied(r, row, signal);
    } catch (e) {
      if (e instanceof InvariantError) throw e;
      this.backoff(r, row, e);
      return null;
    }
  }

  private async drainRow(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<void> {
    // Before any send or retry, read the chain: if the action already took effect, confirm the row.
    const already = await this.satisfiedOrBackoff(r, row, signal);
    if (already === null) return;
    if (already) return this.confirmed(r, row, signal);

    if (row.state === "signed" || row.state === "sent") {
      let st: Awaited<ReturnType<ChainPort["status"]>>;
      try {
        st = await this.d.chain.status(row.sig ?? "", signal);
      } catch (e) {
        return this.backoff(r, row, e);
      }
      if (st.state === "confirmed") return this.confirmed(r, row, signal);
      if (st.state === "failed") return this.refused(r, row, programErrorOf(st.error), false, signal);
      let expired: boolean;
      try {
        expired = (await this.d.chain.blockHeight(signal)) > BigInt(row.lastValidBlockHeight ?? "0");
      } catch (e) {
        return this.backoff(r, row, e);
      }
      if (expired) {
        // It can never land; one more chain read decides between confirmed and a fresh signature.
        const again = await this.satisfiedOrBackoff(r, row, signal);
        if (again === null) return;
        if (again) return this.confirmed(r, row, signal);
        row.state = "pending";
        delete row.sig;
        delete row.wire;
        delete row.lastValidBlockHeight;
        this.d.store.put(r);
      } else if (row.state === "signed") {
        return this.sendAndWait(r, row, signal);
      } else {
        return this.wait(r, row, signal);
      }
    }

    // pending: a fresh signature.
    if (row.action === "commit") {
      let chainNow: bigint;
      try {
        chainNow = await this.d.chain.chainTime(signal);
      } catch (e) {
        return this.backoff(r, row, e);
      }
      if (chainNow > BigInt(r.t0)) return this.reject(r, "commit missed t0");
    }
    const { payer, ix } = this.ixFor(r, row);
    let tx;
    try {
      tx = await this.d.chain.sign(payer, ix, signal);
    } catch (e) {
      return this.backoff(r, row, e);
    }
    row.attempts++;
    row.sig = tx.sig;
    row.wire = tx.wire;
    row.lastValidBlockHeight = tx.lastValidBlockHeight.toString();
    row.state = "signed";
    this.d.store.put(r);
    this.d.failpoint("after_sign");
    return this.sendAndWait(r, row, signal);
  }

  private async sendAndWait(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<void> {
    try {
      await this.d.chain.send(row.wire ?? "", signal);
    } catch (e) {
      if (e instanceof SendRefusedError) return this.refused(r, row, e.programError, e.accountInUse, signal);
      return this.backoff(r, row, e);
    }
    this.d.failpoint("after_send");
    row.state = "sent";
    if (row.action === "commit" && r.state === "SEALING") this.move(r, "send");
    this.d.store.put(r);
    return this.wait(r, row, signal);
  }

  private async wait(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<void> {
    const st = await this.waitFor(row.sig ?? "", BigInt(row.lastValidBlockHeight ?? "0"), signal);
    if (st === "confirmed") {
      this.d.failpoint("after_confirm");
      return this.confirmed(r, row, signal);
    }
    if (st.startsWith("failed:")) return this.refused(r, row, programErrorOf(st), false, signal);
    // Expired or still pending at the deadline: the next drain decides from the chain.
    row.nextAtMs = this.now() + RETRY_BASE_MS;
    this.d.store.put(r);
  }

  /** Polls until confirmed, failed or past its last valid block height (bounded: about 60-90 s). */
  private async waitFor(sig: string, lastValid: bigint, signal?: AbortSignal): Promise<string> {
    const deadline = this.now() + 150_000;
    while (!signal?.aborted && this.now() < deadline) {
      try {
        const st = await this.d.chain.status(sig, signal);
        if (st.state === "confirmed") return "confirmed";
        if (st.state === "failed") return `failed: ${st.error}`;
        if ((await this.d.chain.blockHeight(signal)) > lastValid) {
          // One last look: it may have confirmed in the final valid block.
          const last = await this.d.chain.status(sig, signal);
          return last.state === "confirmed" ? "confirmed" : last.state === "failed" ? `failed: ${last.error}` : "expired";
        }
      } catch (e) {
        if (e instanceof InvariantError) throw e;
        // Transient RPC failure (429, timeout): keep polling until the deadline,
        // then the caller retries from the chain on the next drain.
      }
      await this.d.clock.sleep(this.d.pollMs ?? 1000, signal).catch(() => undefined);
    }
    return "timeout";
  }

  private async satisfied(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<boolean> {
    const c = await this.readCall(r, signal);
    const status: ChainCallStatus = c ? c.status : "absent";
    if (row.action === "resolve" && c?.status === "Resolved" && c.outcome !== row.payload.outcome) {
      throw new InvariantError(`call ${r.callId}: resolved on chain with a different outcome`);
    }
    return ROW_SATISFIED_AT[row.action].includes(status);
  }

  private async confirmed(r: LiveRecord, row: OutboxRow, signal?: AbortSignal): Promise<void> {
    row.state = "confirmed";
    delete row.wire;
    delete row.error;
    if (row.action === "commit" && r.state === "SEALING") this.move(r, "confirm_commit");
    else this.move(r, CONFIRM_EVENT[row.action]);
    this.d.store.put(r);
    const key = ({ commit: "committed", reveal: "revealed", resolve: "resolved", unresolvable: "unresolvable" } as const)[row.action];
    this.stats[key]++;
    this.d.log.info({ callId: r.callId, action: row.action, sig: row.sig }, "confirmed on chain");
    // p is public from the reveal on: only then are raw p, B1 and K logged (D81).
    if (row.action === "reveal") this.d.log.info({ callId: r.callId, rule: r.ruleId, model: r.model ?? null, pBps: r.pBps, rawPBps: r.rawPBps ?? null, b1Bps: r.b1Bps ?? null, calibrationKE4: r.calibrationKE4 ?? null }, "revealed call");
    if (row.action !== "commit") {
      // The row is confirmed and persisted; a transient read failure here only delays
      // the ledger record, which the reconciler rewrites from chain truth.
      try {
        this.writeLedger(r, await this.readCall(r, signal));
      } catch (e) {
        if (e instanceof InvariantError) throw e;
        this.d.log.warn({ callId: r.callId, err: e instanceof Error ? e.name : "error" }, "ledger read failed after confirm; reconcile rewrites it");
      }
    }
  }

  /** The cluster refused or failed the transaction: classify by the program error. */
  private async refused(r: LiveRecord, row: OutboxRow, err: ProgramErrorName | undefined, accountInUse: boolean, signal?: AbortSignal): Promise<void> {
    const already = await this.satisfiedOrBackoff(r, row, signal);
    if (already === null) return;
    if (already) return this.confirmed(r, row, signal);
    if (row.action === "commit") {
      if (accountInUse) throw new InvariantError(`call ${r.callId}: account in use but not with our commitment`);
      if (err === "CommitAfterT0") return this.reject(r, "commit missed t0 (program refused)");
      if (err === "HorizonTooFar" || err === "T0NotMinuteAligned" || err === "UnknownRule") throw new InvariantError(`call ${r.callId}: commit refused with ${err}`);
    }
    if (row.action === "resolve" && err === "BeforeHorizon") return this.later(r, row, (r.horizonTs + 5) * 1000);
    if (row.action === "unresolvable" && err === "BeforeGrace") return this.later(r, row, (r.horizonTs + RESOLVE_GRACE_SECS + 5) * 1000);
    if (err === "NotCommitted" || err === "NotRevealed") return this.reconcile(signal);
    if (err !== undefined) throw new InvariantError(`call ${r.callId}: ${row.action} refused with ${err}`);
    return this.backoff(r, row, new Error("refused without a program error"));
  }

  private later(r: LiveRecord, row: OutboxRow, atMs: number): void {
    row.state = "pending";
    row.nextAtMs = atMs;
    this.d.store.put(r);
  }

  private backoff(r: LiveRecord, row: OutboxRow, e: unknown): void {
    row.error = e instanceof Error ? e.name : "error";
    row.state = row.state === "signed" ? "signed" : "pending";
    row.nextAtMs = this.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(row.attempts, 6));
    this.d.store.put(r);
    this.d.log.warn({ callId: r.callId, action: row.action, err: row.error }, "send failed; retry later");
  }

  /** After the reveal: our own public record of the call (no Coingecko data; D5). */
  private writeLedger(r: LiveRecord, c: CallAccount | null): void {
    if (!this.d.ledgerDir || !c || c.status === "Committed") return;
    mkdirSync(this.d.ledgerDir, { recursive: true });
    const sig = (a: OutboxAction): string | null => r.outbox.find((x) => x.action === a && x.state === "confirmed")?.sig ?? null;
    const rec = {
      call_id: r.callId,
      agent_authority: r.authority,
      agent_pda: r.agentPda,
      call_pda: r.callPda,
      pool: r.pool,
      rule_id: r.ruleId,
      t0: r.t0,
      horizon_ts: r.horizonTs,
      p_bps: r.pBps,
      model: r.model ?? null,
      raw_p_bps: r.rawPBps ?? null,
      b1_bps: r.b1Bps ?? null,
      calibration_k_e4: r.calibrationKE4 ?? null,
      first_pass_grounded: r.firstPassGrounded ?? null,
      card_grounded: r.cardGrounded ?? null,
      gates_ran: r.gatesRan ?? null,
      commitment: r.commitment,
      canonical_call_bytes: r.callBytes,
      salt: toHex(deriveSalt(this.d.saltKey, BigInt(r.callId))),
      committed_ts: Number(c.committedTs),
      status: c.status,
      outcome: c.outcome,
      reason_code: c.status === "Unresolvable" ? c.reasonCode : null,
      tx: { commit: sig("commit"), reveal: sig("reveal"), resolve: sig("resolve"), unresolvable: sig("unresolvable") },
    };
    writeFileAtomic(join(this.d.ledgerDir, `${r.callId}.json`), new TextEncoder().encode(`${JSON.stringify(rec, null, 2)}\n`));
  }
}

/** A synthetic pool address for chaos runs: sha256 of a label, as base58 (not a real pool). */
export function syntheticPool(bytes32: Uint8Array): string {
  return getAddressDecoder().decode(bytes32);
}
