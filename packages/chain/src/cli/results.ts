// pnpm results [--url <rpc>] [--ledger <dir>] [--agent <authority>] [--as-of <unix s>]: writes
// <ledger>/results.json and <ledger>/results.sha256 from chain state (M5; D83). as_of defaults to
// chain time, capped at the evaluation cut-off. `pnpm verify` recomputes the same bytes.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { address } from "@solana/kit";
import { EVALUATION_CUTOFF_TS } from "@tailcall/core";
import { PRODUCTION_AGENT_AUTHORITY, readAgentState, readChaos, readLedgerRecords, resultsFor } from "../ledgerCheck.js";
import { KitChain } from "../port.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const url = arg("--url") ?? "https://api.devnet.solana.com";
const ledgerDir = arg("--ledger") ?? "ledger";
const authority = address(arg("--agent") ?? PRODUCTION_AGENT_AUTHORITY);
const state = await readAgentState(new KitChain(url), authority);
const asOf = arg("--as-of") !== undefined ? Number(arg("--as-of")) : Math.min(state.chainTime, EVALUATION_CUTOFF_TS);
if (!Number.isInteger(asOf) || asOf <= 0) throw new Error("--as-of must be unix seconds");
const r = resultsFor(state, readLedgerRecords(ledgerDir), readChaos(ledgerDir), asOf);
writeFileSync(join(ledgerDir, "results.json"), r.json);
writeFileSync(join(ledgerDir, "results.sha256"), `${r.sha256}  results.json\n`);
console.log(`results: ${join(ledgerDir, "results.json")} as_of ${new Date(asOf * 1000).toISOString()} sha256 ${r.sha256}`);
