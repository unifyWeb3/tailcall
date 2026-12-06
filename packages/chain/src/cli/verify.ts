// pnpm verify [--url <rpc>] [--strict]: the project's one-command check (build prompt section 13).
// Checks so far:
//   1. The program's upgrade authority, read from chain state. It must be none (revoked with
//      --final) before the first sealed call (D77). Until then this warns; --strict makes it fail.
// More checks (recomputed results, commitments, completeness) land with M5. Prints the RPC host
// only, never a full URL (a provider URL can carry an API key).
import { createSolanaRpc, type Address } from "@solana/kit";
import { PROGRAM_ID } from "../program.js";
import { programDataAddressOf, UPGRADEABLE_LOADER, upgradeAuthorityOf } from "../upgradeAuthority.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const url = arg("--url") ?? "https://api.devnet.solana.com";
const strict = process.argv.includes("--strict");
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
const failed = failures > 0 || (strict && warnings > 0);
console.log(`verify: ${failed ? "FAIL" : "OK"} - ${failures} failure(s), ${warnings} warning(s)${strict ? " (strict)" : ""}`);
process.exit(failed ? 1 : 0);
