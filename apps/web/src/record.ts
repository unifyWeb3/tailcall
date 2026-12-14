// The sealed production record, read from Solana devnet the same way the page's #record section
// reads it: getProgramAccounts, decode the Call accounts, count and score. The MCP tool get_record
// returns this so an agent can judge the forecaster before trusting a check.
//
// The skill formula mirrors liveSkill() in apps/web/public/app.js: B1 for a call is the YES share
// of the same rule's calls resolved before its t0, half up, clamped [100, 9900], 5000 when none.
// Only resolved calls with an outcome are scored; the counters skip p_bps = 5000. The rule ids are
// the program's (1 = LP_HOLD_1H, 2 = NO_CRASH_1H), not the agent pipeline's zero-based indexes.
import { decodeAgent, decodeCall, PROGRAM_ID, type CallAccount } from "@tailcall/chain";
import { sha256, utf8 } from "@tailcall/core";

const DEFAULT_RPC = "https://api.devnet.solana.com";
/** The live worker's authority; the record is the calls of the agent account it controls. */
const PRODUCTION_AUTHORITY = "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD";
const AGENT_DISC = sha256(utf8("account:Agent")).slice(0, 8);
const CALL_DISC = sha256(utf8("account:Call")).slice(0, 8);
const RULE_BY_ID: { readonly [id: number]: string } = { 1: "LP_HOLD_1H", 2: "NO_CRASH_1H" };
const CACHE_MS = 60_000;

export interface RuleRecord {
  readonly resolved: number;
  readonly yes: number;
  readonly meanPct: number | null;
}

export interface RecordSummary {
  readonly network: "solana-devnet";
  readonly programId: string;
  readonly upgradeAuthorityRevoked: boolean | null;
  /** Call accounts on chain, whatever their status. */
  readonly sealed: number;
  /** Calls whose forecast is public: Revealed, Resolved or Unresolvable. */
  readonly revealed: number;
  readonly resolved: number;
  readonly unresolvable: number;
  /** Committed or Revealed: sealed, not yet final. */
  readonly pending: number;
  readonly right: number;
  readonly wrong: number;
  readonly skill: { readonly resolved: number; readonly meanBrier: number | null; readonly bss: number | null };
  readonly byRule: { readonly [rule: string]: RuleRecord };
  /** The agent whose calls are counted; null when the caller did not name one. */
  readonly agent: { readonly authority: string; readonly pda: string } | null;
  readonly asOf: string;
  readonly recordUrl: string;
}

const round = (n: number, digits: number): number => Number(n.toFixed(digits));

export function summarise(
  calls: readonly CallAccount[],
  upgradeAuthorityRevoked: boolean | null,
  now = new Date(),
  agent: RecordSummary["agent"] = null,
): RecordSummary {
  const count = (status: CallAccount["status"]): number => calls.filter((c) => c.status === status).length;
  const resolvedCount = count("Resolved");
  const unresolvable = count("Unresolvable");
  const revealed = resolvedCount + unresolvable + count("Revealed");
  const pending = count("Committed") + count("Revealed");

  const scored = calls
    .filter((c): c is CallAccount & { outcome: boolean } => c.status === "Resolved" && c.outcome !== null)
    .sort((a, b) => Number(a.t0 - b.t0));

  let right = 0;
  let wrong = 0;
  for (const c of calls) {
    if (c.status !== "Resolved" || c.outcome === null || c.pBps === 5000) continue;
    if ((c.pBps > 5000) === c.outcome) right++;
    else wrong++;
  }

  let model = 0;
  let base = 0;
  for (const c of scored) {
    const prior = scored.filter((x) => x.ruleId === c.ruleId && x.finalTs < c.t0);
    const yes = prior.filter((x) => x.outcome).length;
    const b1 = prior.length ? Math.min(9900, Math.max(100, Math.floor((yes * 10000) / prior.length + 0.5))) : 5000;
    const o = c.outcome ? 1 : 0;
    model += (c.pBps / 10000 - o) ** 2;
    base += (b1 / 10000 - o) ** 2;
  }
  const n = scored.length;

  const byRule: Record<string, RuleRecord> = {};
  for (const [id, name] of Object.entries(RULE_BY_ID)) {
    const rs = scored.filter((c) => c.ruleId === Number(id));
    byRule[name] = {
      resolved: rs.length,
      yes: rs.filter((c) => c.outcome).length,
      meanPct: rs.length ? round(rs.reduce((sum, c) => sum + c.pBps, 0) / rs.length / 100, 1) : null,
    };
  }

  return {
    network: "solana-devnet",
    programId: PROGRAM_ID,
    upgradeAuthorityRevoked,
    sealed: calls.length,
    revealed,
    resolved: resolvedCount,
    unresolvable,
    pending,
    right,
    wrong,
    skill: { resolved: n, meanBrier: n ? round(model / n, 3) : null, bss: n && base > 0 ? round(1 - model / base, 2) : null },
    byRule,
    agent,
    asOf: now.toISOString(),
    recordUrl: "https://tailcall.vercel.app/#record",
  };
}

interface RpcReply<T> {
  readonly result?: T;
  readonly error?: { readonly message?: string };
}

interface RawAccount {
  readonly pubkey: string;
  readonly account: { readonly data: readonly [string, string] };
}

interface ParsedAccount {
  readonly value: {
    readonly data: {
      readonly parsed?: { readonly info?: { readonly programData?: string; readonly authority?: string | null } };
    };
  } | null;
}

const hasDisc = (data: Uint8Array, disc: Uint8Array): boolean => disc.every((byte, i) => data[i] === byte);

async function rpc<T>(method: string, params: readonly unknown[]): Promise<T> {
  const res = await fetch(DEFAULT_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`RPC ${res.status}`);
  const j = (await res.json()) as RpcReply<T>;
  if (j.error) throw new Error(j.error.message ?? "RPC error");
  if (j.result === undefined) throw new Error("RPC returned no result");
  return j.result;
}

/** true when the program's upgrade authority is revoked; null when the RPC could not say. */
async function readUpgradeAuthorityRevoked(): Promise<boolean | null> {
  try {
    const program = await rpc<ParsedAccount>("getAccountInfo", [PROGRAM_ID, { encoding: "jsonParsed" }]);
    const programData = program.value?.data.parsed?.info?.programData;
    if (!programData) return null;
    const data = await rpc<ParsedAccount>("getAccountInfo", [programData, { encoding: "jsonParsed" }]);
    const authority = data.value?.data.parsed?.info?.authority;
    return authority === undefined || authority === null;
  } catch {
    return null;
  }
}

let cache: { readonly at: number; readonly value: RecordSummary | null } | null = null;
let inflight: Promise<RecordSummary | null> | null = null;

/** The live record, or null when devnet did not answer. Cached for a minute per instance. */
export async function readRecord(nowMs = Date.now()): Promise<RecordSummary | null> {
  if (cache && nowMs - cache.at < CACHE_MS) return cache.value;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const [accounts, revoked] = await Promise.all([
        rpc<readonly RawAccount[]>("getProgramAccounts", [PROGRAM_ID, { encoding: "base64", commitment: "confirmed" }]),
        readUpgradeAuthorityRevoked(),
      ]);
      const decoded = accounts.map((a) => ({ pubkey: a.pubkey, bytes: Uint8Array.from(Buffer.from(a.account.data[0] ?? "", "base64")) }));
      const prod = decoded.find((a) => hasDisc(a.bytes, AGENT_DISC) && decodeAgent(a.bytes).authority === PRODUCTION_AUTHORITY);
      if (!prod) throw new Error("production agent not found");
      const calls = decoded
        .filter((a) => hasDisc(a.bytes, CALL_DISC))
        .map((a) => decodeCall(a.bytes))
        .filter((c) => c.agent === prod.pubkey);
      const value = summarise(calls, revoked, new Date(), { authority: PRODUCTION_AUTHORITY, pda: prod.pubkey });
      cache = { at: Date.now(), value };
      return value;
    } catch {
      cache = { at: Date.now(), value: null };
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
