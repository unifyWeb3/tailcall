// Helper for scripts/chaos.sh (local validator only).
//   chaos-trial keys <dir>              new agent and resolver keys for one trial (mode 600), funded by local airdrop
//   chaos-trial check <dir> <expected>  the trial's assertions, as one JSON line; exit 0 only if all hold
// Assertions (build prompt section 9): exactly one Call account per intended call (and
// calls_committed equal to it), every account matches a local record with the same commitment, no
// record left in DRAFT/VERIFIED/SEALING/SENT and no outbox row left signed or sent ("orphaned"),
// and exactly one successful commit_call transaction per call ("no duplicate events").
// Keys are written to files and never printed.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromBytes, createSolanaRpc, lamports, type Address, type Base58EncodedBytes, type Signature } from "@solana/kit";
import { agentPda, decodeAgent, decodeCall, PROGRAM_ID } from "@tailcall/chain";
import { toHex } from "@tailcall/core";
import { loadDataConfig, loadEnv } from "@tailcall/data";
import { isLocalRpc } from "../live/run.js";
import { LiveStore } from "../live/store.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const url = process.env["SOLANA_RPC_URL"] ?? "http://127.0.0.1:8899";
if (!isLocalRpc(url)) throw new Error("chaos-trial runs against a local validator only");
const rpc = createSolanaRpc(url);
const [cmd, dir, expectedArg] = process.argv.slice(2);
if (!dir) throw new Error("usage: chaos-trial keys|check <dir> [expected]");

function newKeyFile(path: string): void {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  writeFileSync(path, JSON.stringify([...d, ...x]), { mode: 0o600 });
}

const signerOf = (path: string) => createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(path, "utf8")) as number[]));

async function waitSig(sig: Signature): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    const s = value[0];
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("airdrop not confirmed");
}

if (cmd === "keys") {
  for (const k of ["agent", "resolver"]) newKeyFile(join(dir, `${k}.json`));
  for (const k of ["agent", "resolver"]) {
    const s = await signerOf(join(dir, `${k}.json`));
    await waitSig(await rpc.requestAirdrop(s.address, lamports(2_000_000_000n)).send());
  }
  process.exit(0);
}

if (cmd !== "check") throw new Error(`unknown command ${cmd}`);
const expected = Number(expectedArg);
const agent = await signerOf(join(dir, "agent.json"));
const pda = await agentPda(agent.address);
const cfg = loadDataConfig(root, loadEnv(root, process.env));
const records = new LiveStore(join(dir, "state", "live"), cfg.subKeys).list();
const problems: string[] = [];

const accounts = await rpc.getProgramAccounts(PROGRAM_ID, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 8n, bytes: pda as string as Base58EncodedBytes, encoding: "base58" } }] }).send();
const calls = accounts.map((a) => ({ address: a.pubkey as Address, call: decodeCall(Uint8Array.from(Buffer.from(a.account.data[0], "base64"))) }));
const agentData = (await rpc.getAccountInfo(pda, { encoding: "base64", commitment: "confirmed" }).send()).value;
const committed = agentData ? Number(decodeAgent(Uint8Array.from(Buffer.from(agentData.data[0], "base64"))).callsCommitted) : -1;

if (calls.length !== expected) problems.push(`${calls.length} Call accounts, expected ${expected}`);
if (committed !== expected) problems.push(`calls_committed ${committed}, expected ${expected}`);
for (const { address, call } of calls) {
  const r = records.find((x) => x.callId === call.callId.toString());
  if (!r) problems.push(`account ${address} has no local record`);
  else if (r.commitment !== toHex(call.commitment)) problems.push(`account ${address} commitment differs from the record`);
  else if (r.callPda !== address) problems.push(`record ${r.callId} names another PDA`);
}
const pools = new Set(records.filter((r) => r.state === "COMMITTED").map((r) => r.pool));
if (pools.size !== expected) problems.push(`${pools.size} distinct committed pools, expected ${expected}`);
const states: Record<string, number> = {};
for (const r of records) states[r.state] = (states[r.state] ?? 0) + 1;
const orphanRecords = records.filter((r) => ["DRAFT", "VERIFIED", "SEALING", "SENT"].includes(r.state)).length;
const orphanRows = records.flatMap((r) => r.outbox).filter((x) => x.state === "signed" || x.state === "sent").length;
if (orphanRecords) problems.push(`${orphanRecords} record(s) left in a sending state`);
if (orphanRows) problems.push(`${orphanRows} outbox row(s) left signed or sent`);
if (states["REJECTED"]) problems.push(`${states["REJECTED"]} record(s) rejected`);

let commitTxs = 0;
const sigs = await rpc.getSignaturesForAddress(pda, { commitment: "confirmed", limit: 100 }).send();
for (const s of sigs) {
  if (s.err) continue;
  const tx = await rpc.getTransaction(s.signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 0 }).send();
  if (tx?.meta?.logMessages?.some((l) => l.includes("Instruction: CommitCall"))) commitTxs++;
}
if (commitTxs !== expected) problems.push(`${commitTxs} successful commit transactions, expected ${expected}`);

console.log(JSON.stringify({ ok: problems.length === 0, accounts: calls.length, calls_committed: committed, commit_txs: commitTxs, states, orphan_records: orphanRecords, orphan_rows: orphanRows, problems }));
process.exit(problems.length === 0 ? 0 : 1);
