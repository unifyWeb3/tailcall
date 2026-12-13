#!/usr/bin/env node
// Verify a Tailcall receipt the way a third party would: no key, no network.
//
// Usage: node scripts/verify-receipt.mjs <receipt.json>   (or pipe JSON on stdin)
//
// The checks live in apps/web/public/verify-core.js, the same file the browser page
// (https://tailcall.vercel.app/verify.html) and the MCP tool `verify_receipt` run. This file is
// only the command-line surface: it reads the input, supplies node:crypto's SHA-256, and prints
// every reason it found rather than one at a time.
//
// It refuses a receipt when:
//   - the shape is not a Tailcall receipt for this program
//   - a sealed p does not recompute from raw p, B1 and K in integer bps
//   - p_pct, clears_policy or the PASS/BLOCK decision does not match the recomputation
//   - the token-security blocks do not recompute from the four facts in `security`
//   - receiptSha256 is not the SHA-256 of the canonical receipt core
// A receipt older than two hours still verifies (the hash proves integrity, not freshness) but
// prints a warning on stderr.
//
// Exit: 0 VERIFIES, 1 REFUSED, 2 usage/input unreadable.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { verifyReceipt } from "../apps/web/public/verify-core.js";

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function main() {
  const arg = process.argv[2];
  let text;
  if (arg && arg !== "-") {
    try { text = readFileSync(arg, "utf8"); } catch (e) { console.error(`cannot read ${arg}: ${e.message}`); process.exit(2); }
  } else if (!process.stdin.isTTY) {
    text = readFileSync(0, "utf8");
  } else {
    console.error("usage: node scripts/verify-receipt.mjs <receipt.json>   (or pipe JSON on stdin)");
    process.exit(2);
  }
  let receipt;
  try { receipt = JSON.parse(text); } catch (e) { console.error(`input is not JSON: ${e.message}`); process.exit(2); }
  const { kind, failures, warnings } = await verifyReceipt(receipt, sha256Hex);
  for (const w of warnings) console.error(`warning: ${w}`);
  if (failures.length) {
    console.log("REFUSED");
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log("VERIFIES");
  if (kind === "price_check") {
    console.log(`token    ${receipt.token}`);
    console.log(`decision ${receipt.decision}: quote ${receipt.quote_price_usd} vs CoinGecko ${receipt.reference_price_usd}, gap ${receipt.gap_bps} bps (limit ${receipt.max_gap_bps})`);
    console.log(`blocks   ${receipt.blocks.length ? receipt.blocks.join(", ") : "none"}`);
    console.log(`receipt  sha256:${receipt.receiptSha256}`);
    process.exit(0);
  }
  console.log(`pool     ${receipt.pool}`);
  console.log(`decision ${receipt.decision} at ${receipt.policy.name} (${receipt.policy.threshold_pct}%)`);
  console.log(`security ${receipt.security.blocks.length ? receipt.security.blocks.join(", ") : "no blocks"}`);
  console.log(`receipt  sha256:${receipt.receiptSha256}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
