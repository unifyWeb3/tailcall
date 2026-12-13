// The Tailcall receipt verifier, as one pure function with no imports, no I/O and no Node APIs.
//
// The same file is used by:
//   - the browser page /verify.html (WebCrypto SHA-256, nothing leaves the tab)
//   - scripts/verify-receipt.mjs (node:crypto, the CLI a third party runs)
//   - the MCP tool `verify_receipt` (apps/web/src/mcp.ts)
// so a receipt is judged by one implementation on every surface.
//
// It refuses with every reason found rather than one at a time:
//   - the shape is a Tailcall receipt for this program
//   - each sealed p recomputes from raw p, B1 and K in integer bps (the same arithmetic as
//     packages/agent/src/calibration.ts)
//   - p_pct, clears_policy and the PASS/BLOCK decision match the recomputation
//   - the token-security blocks recompute from the four facts in `security` (mirror of
//     apps/web/src/security.ts) and the decision is BLOCK whenever any block applies
//   - receiptSha256 is the SHA-256 of the canonical receipt core
//     (apps/web/src/check.ts receiptCanonical, version 2; apps/web/src/price.ts priceCanonical,
//     version 1)
// A receipt older than two hours still verifies (the hash proves integrity, not freshness) but
// returns a warning.
//
// verifyReceipt(receipt, sha256Hex, { now }) -> Promise<{ kind, failures, warnings }>
// `sha256Hex` takes a string and returns (a promise of) lowercase hex, so the caller supplies
// WebCrypto in a browser and node:crypto in Node. `now` is milliseconds since the epoch.

export const PROGRAM_ID = "3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB";
const P_BPS_MIN = 100;
const P_BPS_MAX = 9900;
const TOP10_BLOCK_PCT = 50;

const known = (x) => typeof x === "string" && x !== "";
const authorityActive = (x) => x !== "no" && x !== "false";

// Mirror of securityBlocks in apps/web/src/security.ts: missing data never passes.
function securityBlocks(s) {
  const out = [];
  const top10 = known(s.top10_holders_pct) ? Number(s.top10_holders_pct) : NaN;
  if (!known(s.mint_authority) || !known(s.freeze_authority) || !Number.isFinite(top10)) out.push("SECURITY_DATA_MISSING");
  if (known(s.mint_authority) && authorityActive(s.mint_authority)) out.push("MINT_AUTHORITY_ACTIVE");
  if (known(s.freeze_authority) && authorityActive(s.freeze_authority)) out.push("FREEZE_AUTHORITY_ACTIVE");
  if (s.is_honeypot === "yes" || s.is_honeypot === "true") out.push("HONEYPOT_FLAGGED");
  if (Number.isFinite(top10) && top10 >= TOP10_BLOCK_PCT) out.push("TOP10_HOLDERS_AT_LEAST_50_PCT");
  return out;
}

// Integer-bps calibration, the same rounding as packages/agent/src/calibration.ts.
function calibrate(rawBps, b1Bps, kE4) {
  if (kE4 === 10_000) return rawBps;
  const num = kE4 * (rawBps - b1Bps);
  const q = Math.trunc(num / 10_000);
  const r = num - q * 10_000;
  const rounded = Math.abs(r) * 2 >= 10_000 ? q + Math.sign(num) : q;
  return Math.min(P_BPS_MAX, Math.max(P_BPS_MIN, b1Bps + rounded));
}

// Mirror of receiptCanonical in apps/web/src/check.ts. Field order is part of the hash.
function canonicalOf(r) {
  return JSON.stringify({
    v: 2,
    pool: r.pool,
    base_token: r.baseToken,
    calibration_k: String(r.calibrationK),
    generated_at: r.checkedAt,
    model: r.model ?? null,
    rules: r.rules.map((x) => [x.rule, x.p_bps, x.raw_p_bps, x.b1_bps, x.gates]),
    security: [r.security.mint_authority ?? null, r.security.freeze_authority ?? null, r.security.is_honeypot ?? null, r.security.top10_holders_pct ?? null],
  });
}

// ---- trade price receipts (kind "price_check"; mirror of apps/web/src/price.ts) ----
const STALE_SECS = 900;
const positive = (s) => {
  if (s === null || s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
};
function gapBps(quote, reference) {
  const q = positive(quote);
  const r = positive(reference);
  return q === null || r === null ? null : Math.round((Math.abs(q - r) / r) * 10_000);
}
function priceBlocks(r) {
  const out = [];
  if (gapBps(r.quote_price_usd, r.reference_price_usd) === null) return ["PRICE_DATA_MISSING"];
  if (gapBps(r.quote_price_usd, r.reference_price_usd) > r.max_gap_bps) out.push("PRICE_GAP_TOO_WIDE");
  const at = Math.floor(Date.parse(r.checkedAt) / 1000);
  if (r.last_trade_ts !== null && Number.isFinite(at) && at - r.last_trade_ts > STALE_SECS) out.push("PRICE_REFERENCE_STALE");
  return out;
}
function priceCanonical(r) {
  return JSON.stringify({
    v: 1,
    kind: "price_check",
    token: r.token,
    quote: r.quote_price_usd,
    reference: r.reference_price_usd,
    reserve: r.reserve_usd,
    last_trade_ts: r.last_trade_ts,
    max_gap_bps: r.max_gap_bps,
    checkedAt: r.checkedAt,
  });
}

async function verifyPriceReceipt(r, sha256Hex, now) {
  const failures = [];
  const warnings = [];
  for (const k of ["token", "quote_price_usd", "reference_price_usd", "reserve_usd", "last_trade_ts", "max_gap_bps", "gap_bps", "blocks", "decision", "checkedAt", "receiptSha256"]) {
    if (!(k in r)) failures.push(`missing field: ${k}`);
  }
  if (failures.length) return { failures, warnings };
  if (r.network !== "solana") failures.push(`network is ${r.network}, not solana`);
  if (!Number.isInteger(r.max_gap_bps) || r.max_gap_bps < 10 || r.max_gap_bps > 2000) failures.push(`max_gap_bps ${r.max_gap_bps} is not a whole number from 10 to 2000`);
  const gap = gapBps(r.quote_price_usd, r.reference_price_usd);
  if (r.gap_bps !== gap) failures.push(`gap_bps ${r.gap_bps} does not recompute from quote ${r.quote_price_usd} and reference ${r.reference_price_usd} (expected ${gap})`);
  const blocks = priceBlocks(r);
  const claimed = Array.isArray(r.blocks) ? r.blocks : null;
  if (claimed === null || claimed.length !== blocks.length || claimed.some((b, i) => b !== blocks[i])) failures.push(`blocks ${JSON.stringify(claimed)} do not match recomputation ${JSON.stringify(blocks)}`);
  const expectedDecision = blocks.length === 0 ? "PASS" : "BLOCK";
  if (r.decision !== expectedDecision) failures.push(`decision is ${r.decision}, recomputation gives ${expectedDecision}`);
  if (typeof r.receiptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.receiptSha256)) {
    failures.push("receiptSha256 is not a lowercase SHA-256 hex string");
  } else {
    const actual = await sha256Hex(priceCanonical(r));
    if (actual !== r.receiptSha256) failures.push(`receiptSha256 ${r.receiptSha256} does not match recomputed canonical hash ${actual} (the receipt was edited, or was not issued by Tailcall)`);
  }
  const t = Date.parse(r.checkedAt);
  if (Number.isNaN(t)) failures.push(`checkedAt ${r.checkedAt} is not a date`);
  else if ((now - t) / 60_000 > 10) warnings.push(`price check is ${((now - t) / 60_000).toFixed(0)} minutes old; prices move, so check again before trading`);
  return { failures, warnings };
}

/**
 * Verify a Tailcall guardrail receipt or trade price receipt.
 * @param {unknown} r parsed receipt JSON
 * @param {(text: string) => string | Promise<string>} sha256Hex lowercase SHA-256 hex of the UTF-8 text
 * @param {{ now?: number }} [options] current time in epoch milliseconds (default Date.now())
 * @returns {Promise<{ kind: "pool_check" | "price_check" | "unknown", failures: string[], warnings: string[] }>}
 */
export async function verifyReceipt(r, sha256Hex, options = {}) {
  const now = options.now ?? Date.now();
  const failures = [];
  const warnings = [];
  if (r === null || typeof r !== "object" || Array.isArray(r)) return { kind: "unknown", failures: ["receipt is not a JSON object"], warnings };
  if (r.kind === "price_check") {
    const out = await verifyPriceReceipt(r, sha256Hex, now);
    return { kind: "price_check", failures: out.failures, warnings: out.warnings };
  }
  for (const k of ["pool", "policy", "decision", "rules", "calibrationK", "checkedAt", "programId", "baseToken", "model", "security", "receiptSha256"]) {
    if (!(k in r)) failures.push(`missing field: ${k}`);
  }
  if (failures.length) return { kind: "pool_check", failures, warnings };
  if (r.programId !== PROGRAM_ID) failures.push(`programId is ${r.programId}, not the Tailcall devnet program ${PROGRAM_ID}`);
  if (!Array.isArray(r.rules) || r.rules.length === 0) failures.push("rules is not a non-empty array");
  const K = r.calibrationK;
  const kE4 = typeof K === "number" ? Math.round(K * 10_000) : NaN;
  if (!(K >= 0 && K <= 1) || Math.abs(K * 10_000 - kE4) > 1e-9) failures.push(`calibrationK ${K} is not a decimal in [0, 1] with at most 4 decimals`);
  const secOk = r.security !== null && typeof r.security === "object" && !Array.isArray(r.security);
  let secBlocks = [];
  if (!secOk) {
    failures.push("security is not an object");
  } else {
    for (const k of ["mint_authority", "freeze_authority", "is_honeypot", "top10_holders_pct"]) {
      if (!(k in r.security)) failures.push(`security.${k} is missing`);
    }
    secBlocks = securityBlocks(r.security);
    const claimed = Array.isArray(r.security.blocks) ? r.security.blocks : null;
    if (claimed === null || claimed.length !== secBlocks.length || claimed.some((b, i) => b !== secBlocks[i])) {
      failures.push(`security.blocks ${JSON.stringify(claimed)} does not match recomputation ${JSON.stringify(secBlocks)}`);
    }
  }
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
      const pass = scored && r.rules.every((x) => x.p_bps !== null && x.p_bps / 100 >= threshold && x.gates === "call") && secBlocks.length === 0;
      const expectedDecision = pass ? "PASS" : "BLOCK";
      if (r.decision !== expectedDecision) failures.push(`decision is ${r.decision}, recomputation from rules, threshold and token security gives ${expectedDecision}`);
    }
  }
  if (typeof r.receiptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.receiptSha256)) {
    failures.push("receiptSha256 is not a lowercase SHA-256 hex string");
  } else if (Array.isArray(r.rules) && secOk) {
    const actual = await sha256Hex(canonicalOf(r));
    if (actual !== r.receiptSha256) failures.push(`receiptSha256 ${r.receiptSha256} does not match recomputed canonical hash ${actual} (the receipt was edited, or was not issued by this check page)`);
  }
  const t = Date.parse(r.checkedAt);
  if (Number.isNaN(t)) {
    failures.push(`checkedAt ${r.checkedAt} is not a date`);
  } else {
    const ageH = (now - t) / 3_600_000;
    if (ageH > 2) warnings.push(`receipt checkedAt is ${ageH.toFixed(1)}h old; integrity still verifies, but the forecast window has passed`);
    if (ageH < -1 / 12) warnings.push("receipt checkedAt is in the future");
  }
  return { kind: "pool_check", failures, warnings };
}
