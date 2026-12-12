#!/usr/bin/env node
// Verify a Tailcall guardrail receipt the way a third party would: no key, no network.
//
// Usage: node scripts/verify-receipt.mjs <receipt.json>   (or pipe JSON on stdin)
//
// Checks, and refuses (exit 1) with every reason found rather than one at a time:
//   - the shape is a Tailcall receipt for this program
//   - each sealed p recomputes from raw p, B1 and K in integer bps (the same
//     arithmetic as packages/agent/src/calibration.ts, mirrored here so the
//     check needs no build and no dependencies)
//   - p_pct, clears_policy and the PASS/BLOCK decision match the recomputation
//   - receiptSha256 is the SHA-256 of the canonical receipt core
//     (apps/web/src/check.ts receiptCanonical, mirrored here)
// A receipt older than two hours still verifies (the hash proves integrity, not
// freshness) but prints a warning on stderr.
//
// Exit: 0 VERIFIES, 1 REFUSED, 2 usage/input unreadable.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";
const P_BPS_MIN = 100;
const P_BPS_MAX = 9900;

function calibrate(rawBps, b1Bps, kE4) {
  if (kE4 === 10_000) return rawBps;
  const num = kE4 * (rawBps - b1Bps);
  const q = Math.trunc(num / 10_000);
  const r = num - q * 10_000;
  const rounded = Math.abs(r) * 2 >= 10_000 ? q + Math.sign(num) : q;
  return Math.min(P_BPS_MAX, Math.max(P_BPS_MIN, b1Bps + rounded));
}

function canonicalOf(r) {
  return JSON.stringify({
    v: 1,
    pool: r.pool,
    base_token: r.baseToken,
    calibration_k: String(r.calibrationK),
    generated_at: r.checkedAt,
    model: r.model ?? null,
    rules: r.rules.map((x) => [x.rule, x.p_bps, x.raw_p_bps, x.b1_bps, x.gates]),
  });
}

export function verifyReceipt(r) {
  const failures = [];
  const warnings = [];
  if (r === null || typeof r !== "object" || Array.isArray(r)) return { failures: ["receipt is not a JSON object"], warnings };
  for (const k of ["pool", "policy", "decision", "rules", "calibrationK", "checkedAt", "programId", "baseToken", "model", "receiptSha256"]) {
    if (!(k in r)) failures.push(`missing field: ${k}`);
  }
  if (failures.length) return { failures, warnings };
  if (r.programId !== PROGRAM_ID) failures.push(`programId is ${r.programId}, not the Tailcall devnet program ${PROGRAM_ID}`);
  if (!Array.isArray(r.rules) || r.rules.length === 0) failures.push("rules is not a non-empty array");
  const K = r.calibrationK;
  const kE4 = typeof K === "number" ? Math.round(K * 10_000) : NaN;
  if (!(K >= 0 && K <= 1) || Math.abs(K * 10_000 - kE4) > 1e-9) failures.push(`calibrationK ${K} is not a decimal in [0, 1] with at most 4 decimals`);
  const threshold = r.policy && typeof r.policy === "object" ? r.policy.threshold_pct : undefined;
  if (typeof threshold !== "number") failures.push("policy.threshold_pct is not a number");
  if (Array.isArray(r.rules)) {
    for (const x of r.rules) {
      const name = x.rule ?? "?";
      if (x.threshold_pct !== threshold) failures.push(`${name}: threshold_pct ${x.threshold_pct} does not match policy threshold ${threshold}`);
      if (x.p_bps !== null && x.raw_p_bps !== null && x.b1_bps !== null && Number.isFinite(kE4)) {
        const expected = calibrate(x.raw_p_bps, x.b1_bps, kE4);
        if (expected !== x.p_bps) failures.push(`${name}: p_bps ${x.p_bps} does not recompute from raw ${x.raw_p_bps}, B1 ${x.b1_bps}, K ${K} (expected ${expected})`);
      }
      const expectedPct = x.p_bps === null ? null : Number((x.p_bps / 100).toFixed(1));
      if (x.p_pct !== expectedPct) failures.push(`${name}: p_pct ${x.p_pct} does not match p_bps ${x.p_bps} (expected ${expectedPct})`);
      const expectedClears = x.p_bps !== null && typeof threshold === "number" && x.p_bps / 100 >= threshold;
      if (x.clears_policy !== expectedClears) failures.push(`${name}: clears_policy ${x.clears_policy} does not match recomputation (expected ${expectedClears})`);
    }
    if (typeof threshold === "number" && r.rules.length > 0) {
      const scored = r.rules.some((x) => x.p_bps !== null);
      const pass = scored && r.rules.every((x) => x.p_bps !== null && x.p_bps / 100 >= threshold && x.gates === "call");
      const expectedDecision = pass ? "PASS" : "BLOCK";
      if (r.decision !== expectedDecision) failures.push(`decision is ${r.decision}, recomputation from rules and threshold gives ${expectedDecision}`);
    }
  }
  if (typeof r.receiptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.receiptSha256)) {
    failures.push("receiptSha256 is not a lowercase SHA-256 hex string");
  } else if (Array.isArray(r.rules)) {
    const actual = createHash("sha256").update(canonicalOf(r), "utf8").digest("hex");
    if (actual !== r.receiptSha256) failures.push(`receiptSha256 ${r.receiptSha256} does not match recomputed canonical hash ${actual} (the receipt was edited, or was not issued by this check page)`);
  }
  const t = Date.parse(r.checkedAt);
  if (Number.isNaN(t)) {
    failures.push(`checkedAt ${r.checkedAt} is not a date`);
  } else {
    const ageH = (Date.now() - t) / 3_600_000;
    if (ageH > 2) warnings.push(`receipt checkedAt is ${ageH.toFixed(1)}h old; integrity still verifies, but the forecast window has passed`);
    if (ageH < -1 / 12) warnings.push("receipt checkedAt is in the future");
  }
  return { failures, warnings };
}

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
  const { failures, warnings } = verifyReceipt(receipt);
  for (const w of warnings) console.error(`warning: ${w}`);
  if (failures.length) {
    console.log("REFUSED");
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log("VERIFIES");
  console.log(`pool     ${receipt.pool}`);
  console.log(`decision ${receipt.decision} at ${receipt.policy.name} (${receipt.policy.threshold_pct}%)`);
  console.log(`receipt  sha256:${receipt.receiptSha256}`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
