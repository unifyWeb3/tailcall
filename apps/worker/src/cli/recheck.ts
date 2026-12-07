// pnpm recheck <call_id> [--ledger <dir>] [--agent <authority>] [--url <rpc>] [--keyless]
// (build prompt section 13; docs/CLAIM_LEDGER.md section 6). Re-derives one call's outcome from its
// public resolution parameters (pool, rule, t0, horizon in the ledger record, checked against the
// on-chain commitment first) with YOUR Coingecko key, and compares it with the on-chain outcome.
//
// The payload is never kept: the fetch runs against a fresh temporary data directory, encrypted
// under a random key that exists only in this process, and the directory is deleted on exit. Only
// the derived outcome is printed, never a value from the response.
//
// Without COINGECKO_API_KEY it prints "SKIPPED (no key)" and exits 3: a skip is never a pass.
// --keyless uses the keyless GeckoTerminal API, which serves OHLCV (NO_CRASH_1H) only.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { address } from "@solana/kit";
import { checkRecords, KitChain, PRODUCTION_AGENT_AUTHORITY, readAgentState, readLedgerRecords } from "@tailcall/chain";
import { deriveSubKeys, RULE_SPECS, RULES, type RuleId } from "@tailcall/core";
import { createLogger, openRuntime, type DataConfig } from "@tailcall/data";
import { attemptResolution } from "../resolver.js";
import { ShadowDb } from "../shadowDb.js";

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const callId = argv.find((a, i) => /^[0-9]{1,20}$/.test(a) && !["--ledger", "--agent", "--url"].includes(argv[i - 1] ?? ""));
if (!callId) {
  console.error("usage: pnpm recheck <call_id> [--ledger dir] [--agent authority] [--url rpc] [--keyless]");
  process.exit(2);
}
const url = arg("--url") ?? "https://api.devnet.solana.com";
const ledgerDir = arg("--ledger") ?? "ledger";
const authority = address(arg("--agent") ?? PRODUCTION_AGENT_AUTHORITY);
const keyless = argv.includes("--keyless");
const apiKey = process.env["COINGECKO_API_KEY"];

const record = readLedgerRecords(ledgerDir).find((r) => r.call_id === callId);
if (!record) {
  console.error(`recheck: call ${callId} has no record in ${ledgerDir}/calls`);
  process.exit(2);
}
const rule = RULE_SPECS[record.rule_id as RuleId]?.name ?? `rule ${record.rule_id}`;
console.log(`recheck: call ${callId}, ${rule}, pool ${record.pool}, window ${new Date(record.t0 * 1000).toISOString()} to ${new Date(record.horizon_ts * 1000).toISOString()}`);

// The record's parameters are trusted only if the on-chain commitment binds them.
const state = await readAgentState(new KitChain(url), authority);
const rep = checkRecords(state, authority, [record]);
const bindFailures = rep.failures.filter((f) => f.startsWith(`call ${callId}:`));
if (bindFailures.length) {
  for (const f of bindFailures) console.log(`recheck: FAIL ${f}`);
  process.exit(1);
}
const acc = state.calls.find((c) => c.callId.toString() === callId);
const chainOutcome = acc?.status === "Resolved" ? (acc.outcome ? "YES" : "NO") : acc?.status === "Unresolvable" ? `Unresolvable (code ${acc.reasonCode})` : `not final (${acc?.status ?? "absent"})`;
console.log(`recheck: commitment binds the parameters; on-chain outcome ${chainOutcome}`);

if (!keyless && (apiKey === undefined || apiKey === "")) {
  console.log("recheck: SKIPPED (no key). Set COINGECKO_API_KEY to your own key, or pass --keyless for NO_CRASH_1H.");
  process.exit(3);
}
if (keyless && record.rule_id !== RULES.NO_CRASH_1H) {
  console.log("recheck: SKIPPED (no key): LP_HOLD_1H needs liquidity_events, which needs a Coingecko Analyst key or higher.");
  process.exit(3);
}

const dir = mkdtempSync(join(tmpdir(), "tailcall-recheck-"));
let code = 1;
try {
  const ledgerKey = randomBytes(32);
  const cfg: DataConfig = {
    provider: keyless ? "keyless" : "key",
    coingeckoApiKey: keyless ? undefined : apiKey,
    rpmBudget: 30,
    ledgerKey,
    subKeys: deriveSubKeys(ledgerKey),
    publishEvidenceHashes: false,
    dataDir: dir,
    secrets: apiKey ? [apiKey] : [],
  };
  const rt = openRuntime(cfg, createLogger(cfg.secrets, undefined, "warn"));
  try {
    // source "dev": the resolution feeds no aggregate.
    const a = await attemptResolution({ client: rt.client, store: rt.store, sdb: new ShadowDb(rt.db), nowMs: () => Date.now() }, { pool: record.pool, dex: null, rule_id: record.rule_id, t0: record.t0, horizon_ts: record.horizon_ts, source: "dev" });
    const mine = a.kind === "resolved" ? (a.outcome ? "YES" : "NO") : a.kind === "unresolvable" ? `Unresolvable (${a.code})` : `could not fetch (${a.failure}: ${a.why})`;
    console.log(`recheck: re-derived outcome ${mine}`);
    if (a.kind === "retry") {
      console.log("recheck: INCONCLUSIVE (the data could not be read; try again or check your key's plan)");
      code = 4;
    } else if (mine === chainOutcome || (a.kind === "unresolvable" && chainOutcome.startsWith("Unresolvable"))) {
      console.log("recheck: MATCH");
      code = 0;
    } else {
      console.log("recheck: MISMATCH");
      code = 1;
    }
  } finally {
    rt.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
