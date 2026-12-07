// The agent's results and the checks behind `pnpm verify` (build prompt section 13; M5; D83).
// Reads chain state through a ChainReader (KitChain in the CLIs, the worker's port in a tick), the
// committed call records in `<ledger>/calls/*.json`, and recomputes:
//   - per record: call_id from (authority, pool, rule, t0); the commitment from the revealed call
//     bytes and salt; the bytes' p, rule, t0 and horizon against the Call account; committed_ts ≤ t0;
//     status and outcome against the account;
//   - completeness (C4): Agent.calls_committed = Call accounts; every revealed account has a record;
//   - results.json at its own `as_of`, byte for byte, and results.sha256.
// No key and no funds are needed. No Coingecko value is read or written.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddressEncoder, type Address } from "@solana/kit";
import { commitment, computeResults, deriveCallId, fromHex, parseCallBytes, resultsBytes, sha256, toHex, utf8, type ChainCallView, type ChaosSummary, type RuleId } from "@tailcall/core";
import { agentPda, decodeAgent, decodeCall, PROGRAM_ID, type CallAccount } from "./program.js";

/** The production agent's authority (public key of agent.json; never the key itself). */
export const PRODUCTION_AGENT_AUTHORITY = "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD";

export interface ChainReader {
  chainTime(signal?: AbortSignal): Promise<bigint>;
  account(a: Address, signal?: AbortSignal): Promise<Uint8Array | null>;
  agentCallAccounts(agentPda: Address, signal?: AbortSignal): Promise<Uint8Array[]>;
}

/** A public call record (written by the live worker at reveal and after; ledger/calls/<call_id>.json). */
export interface LedgerRecord {
  readonly call_id: string;
  readonly agent_authority: string;
  readonly agent_pda: string;
  readonly call_pda: string;
  readonly pool: string;
  readonly rule_id: number;
  readonly t0: number;
  readonly horizon_ts: number;
  readonly p_bps: number;
  readonly commitment: string;
  readonly canonical_call_bytes: string;
  readonly salt: string;
  readonly status: string;
  readonly outcome: boolean | null;
  readonly first_pass_grounded?: boolean | null;
  readonly card_grounded?: boolean | null;
}

export function readLedgerRecords(ledgerDir: string): LedgerRecord[] {
  const dir = join(ledgerDir, "calls");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^[0-9]{1,20}\.json$/.test(f))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as LedgerRecord);
}

export function readChaos(ledgerDir: string): ChaosSummary | null {
  const p = join(ledgerDir, "chaos.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as ChaosSummary) : null;
}

export function viewOf(c: CallAccount): ChainCallView {
  return {
    call_id: c.callId.toString(),
    rule_id: c.ruleId,
    t0: Number(c.t0),
    horizon_ts: Number(c.horizonTs),
    committed_ts: Number(c.committedTs),
    revealed_ts: Number(c.revealedTs),
    final_ts: Number(c.finalTs),
    status: c.status,
    p_bps: c.pBps,
    outcome: c.outcome,
    reason_code: c.reasonCode,
  };
}

export interface AgentChainState {
  readonly agentPda: Address;
  readonly callsCommitted: number;
  readonly calls: CallAccount[];
  readonly chainTime: number;
}

export async function readAgentState(chain: ChainReader, authority: Address, signal?: AbortSignal): Promise<AgentChainState> {
  const pda = await agentPda(authority);
  const [agentData, accounts, now] = await Promise.all([chain.account(pda, signal), chain.agentCallAccounts(pda, signal), chain.chainTime(signal)]);
  const calls = accounts.map(decodeCall).filter((c) => c.agent === pda);
  return { agentPda: pda, callsCommitted: agentData ? Number(decodeAgent(agentData).callsCommitted) : 0, calls, chainTime: Number(now) };
}

/** results.json for the agent as of `asOf` (default: chain time, at most the evaluation cut-off). */
export function resultsFor(state: AgentChainState, records: readonly LedgerRecord[], chaos: ChaosSummary | null, asOf: number): { json: string; sha256: string } {
  const sealedRecords = records.filter((r) => r.first_pass_grounded !== undefined && r.first_pass_grounded !== null);
  const grounding = sealedRecords.length
    ? {
        sealed_with_record: sealedRecords.length,
        first_pass_grounded: sealedRecords.filter((r) => r.first_pass_grounded === true).length,
        ungrounded_numerals: records.filter((r) => r.card_grounded === false).length,
      }
    : null;
  const r = computeResults({
    program: PROGRAM_ID,
    agent_pda: state.agentPda,
    as_of: asOf,
    calls_committed: state.callsCommitted,
    calls: state.calls.map(viewOf),
    ledger_records: records.length,
    grounding,
    chaos,
  });
  const json = resultsBytes(r);
  return { json, sha256: toHex(sha256(utf8(json))) };
}

export interface CheckReport {
  readonly failures: string[];
  readonly warnings: string[];
  readonly notes: string[];
}

const RANK: Readonly<Record<string, number>> = { Committed: 0, Revealed: 1, Resolved: 2, Unresolvable: 2 };

/** Every record against its account, and the counters (C4). */
export function checkRecords(state: AgentChainState, authority: Address, records: readonly LedgerRecord[]): CheckReport {
  const failures: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const byId = new Map(state.calls.map((c) => [c.callId.toString(), c]));
  const authBytes = Uint8Array.from(getAddressEncoder().encode(authority));
  for (const r of records) {
    const id = `call ${r.call_id}`;
    if (r.agent_authority !== authority || r.agent_pda !== state.agentPda) {
      failures.push(`${id}: record names another agent`);
      continue;
    }
    const acc = byId.get(r.call_id);
    if (!acc) {
      failures.push(`${id}: no Call account on chain`);
      continue;
    }
    try {
      const bytes = fromHex(r.canonical_call_bytes);
      const call = parseCallBytes(bytes);
      const poolBytes = Uint8Array.from(getAddressEncoder().encode(r.pool as Address));
      const callId = deriveCallId(authBytes, poolBytes, call.ruleId as RuleId, call.t0);
      if (callId.toString() !== r.call_id) failures.push(`${id}: call_id does not derive from (authority, pool, rule, t0)`);
      if (toHex(call.pool) !== toHex(poolBytes)) failures.push(`${id}: the call bytes name another pool`);
      const recomputed = toHex(commitment(authBytes, callId, call, fromHex(r.salt)));
      if (recomputed !== r.commitment || recomputed !== toHex(acc.commitment)) failures.push(`${id}: commitment recomputed from the revealed bytes and salt does not match the account`);
      if (call.ruleId !== acc.ruleId || call.t0 !== acc.t0 || call.horizonTs !== acc.horizonTs) failures.push(`${id}: rule or window differs from the account`);
      if (acc.status !== "Committed" && call.pBps !== acc.pBps) failures.push(`${id}: p in the bytes differs from the revealed p`);
      if (call.pBps !== r.p_bps) failures.push(`${id}: record p differs from its bytes`);
    } catch (e) {
      failures.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (acc.committedTs > acc.t0) failures.push(`${id}: committed after t0`);
    const rank = RANK[r.status] ?? -1;
    const chainRank = RANK[acc.status] ?? -1;
    if (rank > chainRank || (rank === chainRank && r.status !== acc.status)) failures.push(`${id}: record status ${r.status}, chain ${acc.status}`);
    else if (rank < chainRank) warnings.push(`${id}: record (${r.status}) is behind the chain (${acc.status}); the next tick rewrites it`);
    if (r.status === acc.status && acc.status === "Resolved" && r.outcome !== acc.outcome) failures.push(`${id}: outcome differs from the account`);
  }
  const recorded = new Set(records.map((r) => r.call_id));
  for (const c of state.calls) {
    if (c.status !== "Committed" && !recorded.has(c.callId.toString())) failures.push(`call ${c.callId}: ${c.status} on chain but missing from the ledger`);
  }
  if (state.callsCommitted !== state.calls.length) failures.push(`agent.calls_committed ${state.callsCommitted} differs from ${state.calls.length} Call accounts`);
  const unrevealed = state.calls.filter((c) => c.status === "Committed").length;
  notes.push(`${state.calls.length} Call account(s), calls_committed ${state.callsCommitted}, ${records.length} ledger record(s), ${unrevealed} sealed and not yet revealed`);
  return { failures, warnings, notes };
}
