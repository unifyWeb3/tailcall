// pnpm chain:smoke --url <rpc> [--airdrop]: one demonstration call through the deployed program.
// init_agent (if needed) → commit_call → reveal_call (relayed by the deployer) → resolve_call
// before the horizon (must fail with BeforeHorizon) → read both accounts back.
//
// It uses the separate demonstration agent key (smoke-agent.json), never the production agent,
// so the production agent's calls_committed counts only real sealed calls (D18). The call is a
// labelled demonstration: a synthetic pool (sha256 of a label, not a real address), the constant
// p = 5000 model descriptor and no claims. No Coingecko data is involved. Keys are read from
// TAILCALL_KEYS_DIR (default ~/.config/tailcall/keys); no key is printed or logged.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  airdropFactory, appendTransactionMessageInstruction, assertIsTransactionWithBlockhashLifetime, createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions,
  createTransactionMessage, getSignatureFromTransaction, lamports, pipe, sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
  type Address, type Instruction, type KeyPairSigner,
} from "@solana/kit";
import { chooseT0, deriveSubKeys, fromHex, parseLedgerKey, RULE_SPECS, RULES, sha256, toHex, utf8 } from "@tailcall/core";
import { loadEnv } from "@tailcall/data";
import { agentPda, callPda, commitCallIx, decodeAgent, decodeCall, initAgentIx, programErrorOf, resolveCallIx, revealCallIx } from "../program.js";
import { seal } from "../seal.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const url = arg("--url");
if (!url) throw new Error("--url <rpc> is required (for example http://127.0.0.1:8899 or https://api.devnet.solana.com)");
const wsUrl = url.replace(/^http/, "ws").replace(/:8899\b/, ":8900");
const keysDir = process.env["TAILCALL_KEYS_DIR"] ?? join(homedir(), ".config", "tailcall", "keys");
const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

const loadKey = async (name: string): Promise<KeyPairSigner> =>
  createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(join(keysDir, `${name}.json`), "utf8")) as number[]));

const rpc = createSolanaRpc(url);
const rpcSubscriptions = createSolanaRpcSubscriptions(wsUrl);
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

async function send(payer: KeyPairSigner, ix: Instruction): Promise<string> {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstruction(ix, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  assertIsTransactionWithBlockhashLifetime(tx);
  await sendAndConfirm(tx, { commitment: "confirmed" });
  return getSignatureFromTransaction(tx);
}

async function accountData(a: Address): Promise<Uint8Array | null> {
  const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
  return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
}

const deployer = await loadKey("deployer");
const agentKey = await loadKey("smoke-agent");
const resolver = await loadKey("resolver");
if (process.argv.includes("--airdrop")) {
  const airdrop = airdropFactory({ rpc, rpcSubscriptions });
  for (const s of [deployer, agentKey]) await airdrop({ recipientAddress: s.address, lamports: lamports(2_000_000_000n), commitment: "confirmed" });
}

const out: Record<string, unknown> = { rpc: url.replace(/\?.*$/, ""), program: (await import("../program.js")).PROGRAM_ID, agent_authority: agentKey.address, resolver: resolver.address };
const agent = await agentPda(agentKey.address);
out["agent_pda"] = agent;
if ((await accountData(agent)) === null) out["init_agent_tx"] = await send(agentKey, initAgentIx(agentKey, agent, "tailcall-m3-smoke", resolver.address));

// Chain time decides t0 (D28: the program refuses a commit after t0).
const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
const chainNow = BigInt(await rpc.getBlockTime(slot).send());
const t0 = chooseT0(chainNow);
const ruleId = RULES.LP_HOLD_1H;
const env = loadEnv(root, process.env);
const saltKey = deriveSubKeys(parseLedgerKey(env["LEDGER_KEY"])).salt;
const call = {
  ruleId,
  pool: sha256(utf8("tailcall/m3-smoke/synthetic-pool")),
  t0,
  horizonTs: t0 + BigInt(RULE_SPECS[ruleId].horizonSecs),
  pBps: 5000,
  thresholdParam: RULE_SPECS[ruleId].thresholdParam,
  modelIdHash: fromHex("cf48f292b9014fdbe9ad0931ecbc7725b6023091e1af52e24aeba3c2803de2aa"), // constant-5000
  gateBits: 0,
  claimIds: [],
};
const s = seal(agentKey.address, call, saltKey);
const callAddr = await callPda(agent, s.callId);
Object.assign(out, { chain_time_at_decision: Number(chainNow), t0: Number(t0), horizon_ts: Number(call.horizonTs), call_id: s.callId.toString(), call_pda: callAddr, commitment: toHex(s.commitment), canonical_call_bytes: toHex(s.callBytes) });
out["commit_tx"] = await send(agentKey, commitCallIx(agentKey, agent, callAddr, { callId: s.callId, commitment: s.commitment, evidenceRoot: new Uint8Array(32), evidenceCount: 0, ruleId, horizonTs: call.horizonTs }));
// A retried commit of the same call_id must fail (init on the PDA).
out["recommit"] = await send(agentKey, commitCallIx(agentKey, agent, callAddr, { callId: s.callId, commitment: s.commitment, evidenceRoot: new Uint8Array(32), evidenceCount: 0, ruleId, horizonTs: call.horizonTs })).then(
  () => "UNEXPECTED: accepted",
  (e: unknown) => (String((e as { context?: { logs?: string[] } }).context?.logs ?? e).includes("already in use") ? "refused: account already in use" : `refused: ${programErrorOf(JSON.stringify(e)) ?? "other"}`),
);
// Permissionless relay: the deployer reveals the agent's call.
out["reveal_tx"] = await send(deployer, revealCallIx(deployer, agent, callAddr, s.callId, s.callBytes, s.salt, call.pBps));
out["resolve_before_horizon"] = await send(resolver, resolveCallIx(resolver, agent, callAddr, s.callId, true, new Uint8Array(32))).then(
  () => "UNEXPECTED: accepted",
  (e: unknown) => `refused: ${programErrorOf(String(e) + JSON.stringify(e, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) ?? "unrecognised error"}`,
);
const c = decodeCall((await accountData(callAddr)) as Uint8Array);
const a = decodeAgent((await accountData(agent)) as Uint8Array);
out["call_account"] = { status: c.status, rule_id: c.ruleId, t0: Number(c.t0), horizon_ts: Number(c.horizonTs), committed_ts: Number(c.committedTs), committed_slot: Number(c.committedSlot), committed_ts_le_t0: c.committedTs <= c.t0, p_bps: c.pBps, commitment_matches: toHex(c.commitment) === toHex(s.commitment), evidence_root_zero: c.evidenceRoot.every((x) => x === 0) };
out["agent_account"] = { name: a.name, calls_committed: Number(a.callsCommitted), calls_revealed: Number(a.callsRevealed), calls_resolved: Number(a.callsResolved), resolver: a.resolver };
console.log(JSON.stringify(out, null, 2));
process.exit(0);
