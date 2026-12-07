// pnpm verify [--url <rpc>] [--ledger <dir>] [--agent <authority>] [--strict]: the project's
// one-command check (build prompt section 13). No key, no funds. Checks:
//   1. The program's upgrade authority, read from chain state. It must be none (revoked with
//      --final) before the first sealed call (D77). Until then this warns; --strict makes it fail.
//   2. Every call record in <ledger>/calls against its on-chain Call account: call_id derivation,
//      the commitment recomputed from the revealed call bytes and salt, p, rule, window,
//      committed_ts <= t0, status and outcome (packages/chain/src/ledgerCheck.ts).
//   3. Completeness (C4): calls_committed = Call accounts; every revealed account has a record.
//   4. <ledger>/results.json recomputed from chain state at its own as_of, byte for byte, and
//      its hash against <ledger>/results.sha256.
// Defaults: --ledger ledger (the tick-state branch keeps the live ledger), --agent the production
// agent. Prints the RPC host only, never a full URL (a provider URL can carry an API key).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import { checkRecords, PRODUCTION_AGENT_AUTHORITY, readAgentState, readChaos, readLedgerRecords, resultsFor } from "../ledgerCheck.js";
import { KitChain } from "../port.js";
import { PROGRAM_ID } from "../program.js";
import { programDataAddressOf, UPGRADEABLE_LOADER, upgradeAuthorityOf } from "../upgradeAuthority.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const url = arg("--url") ?? "https://api.devnet.solana.com";
const strict = process.argv.includes("--strict");
const ledgerDir = arg("--ledger") ?? "ledger";
const authority = address(arg("--agent") ?? PRODUCTION_AGENT_AUTHORITY);
const rpc = createSolanaRpc(url);

async function account(a: Address): Promise<{ owner: string; data: Uint8Array } | null> {
  const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "finalized" }).send();
  return value ? { owner: value.owner, data: Uint8Array.from(Buffer.from(value.data[0], "base64")) } : null;
}

let warnings = 0;
let failures = 0;
console.log(`verify: rpc host ${new URL(url).host}, program ${PROGRAM_ID}`);
const program = await account(PROGRAM_ID);
if (!program) {
  console.log("verify: FAIL program account not found on this cluster");
  failures++;
} else if (program.owner !== UPGRADEABLE_LOADER) {
  console.log(`verify: FAIL program owner is ${program.owner}, expected the upgradeable loader`);
  failures++;
} else {
  const pd = programDataAddressOf(program.data);
  const pdAcc = await account(pd);
  if (!pdAcc) {
    console.log(`verify: FAIL programdata ${pd} not found`);
    failures++;
  } else {
    const { slot, authority } = upgradeAuthorityOf(pdAcc.data);
    console.log(`verify: upgrade authority ${authority ?? "none (immutable)"}; last deployed in slot ${slot}; programdata ${pd}`);
    if (authority !== null) {
      console.log("verify: WARN the program is still upgradeable; it must be revoked with --final before the first sealed call (D77)");
      warnings++;
    }
  }
}

// 2-3. Ledger records against the chain, and completeness.
const state = await readAgentState(new KitChain(url), authority);
const records = readLedgerRecords(ledgerDir);
console.log(`verify: agent ${authority} (PDA ${state.agentPda}); ledger ${ledgerDir}`);
const rep = checkRecords(state, authority, records);
for (const n of rep.notes) console.log(`verify: ${n}`);
for (const w of rep.warnings) console.log(`verify: WARN ${w}`);
for (const f of rep.failures) console.log(`verify: FAIL ${f}`);
warnings += rep.warnings.length;
failures += rep.failures.length;

// 4. results.json at its own as_of, and its hash.
const resultsPath = join(ledgerDir, "results.json");
if (existsSync(resultsPath)) {
  const committed = readFileSync(resultsPath, "utf8");
  const asOf = (JSON.parse(committed) as { as_of: number }).as_of;
  const again = resultsFor(state, records, readChaos(ledgerDir), asOf);
  const shaPath = join(ledgerDir, "results.sha256");
  const sha = existsSync(shaPath) ? readFileSync(shaPath, "utf8").trim().split(/\s+/)[0] : null;
  if (again.json !== committed) {
    console.log(`verify: FAIL results.json differs from the recomputation at as_of ${asOf}`);
    failures++;
  } else if (sha !== again.sha256) {
    console.log(`verify: FAIL results.sha256 ${sha ?? "(missing)"} does not hash results.json (${again.sha256})`);
    failures++;
  } else {
    console.log(`verify: results.json recomputed at as_of ${new Date(asOf * 1000).toISOString()}: identical; sha256 ${again.sha256}`);
  }
} else if (records.length === 0 && state.calls.length === 0) {
  console.log("verify: no calls yet for this agent; nothing to score (no results.json)");
} else {
  console.log(`verify: FAIL ${resultsPath} is missing while the agent has calls`);
  failures++;
}

const failed = failures > 0 || (strict && warnings > 0);
console.log(`verify: ${failed ? "FAIL" : "OK"} - ${failures} failure(s), ${warnings} warning(s)${strict ? " (strict)" : ""}`);
process.exit(failed ? 1 : 0);
