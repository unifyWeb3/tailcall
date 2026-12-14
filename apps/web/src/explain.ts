// Why the guardrail said PASS or BLOCK, one line per reason, each naming the number, the limit and
// where the number came from (D93). Computed on the server from the same fields the receipt carries,
// so the page and the MCP tool give the same answer. Derived data: it is not hashed, and the
// decision itself is still recomputed by apps/web/public/verify-core.js.
import { POLICIES, type PolicyKey } from "./policy.js";
import { TOP10_BLOCK_PCT, type Security, type SecurityBlock } from "./security.js";

export interface ExplainRule {
  readonly rule: string;
  readonly decision: string;
  readonly p_bps: number | null;
  readonly raw_p_bps: number | null;
  readonly b1_bps: number;
  readonly failures: readonly string[];
}

export interface Reason {
  readonly code: string;
  readonly kind: "forecast" | "gate" | "security";
  readonly text: string;
  /** Where the numbers came from. */
  readonly source: string;
}

export interface Why {
  readonly decision: "PASS" | "BLOCK";
  readonly headline: string;
  /** What blocked it; empty on a PASS. */
  readonly reasons: readonly Reason[];
  /** What it cleared; on a BLOCK these are the checks that did not fail. */
  readonly cleared: readonly string[];
}

const TOKEN_INFO = "CoinGecko /onchain/networks/solana/tokens/{address}/info";
const FORECAST = "Tailcall forecast: the analyst's raw p, checked by the verifier, pulled toward the base rate B1";
const pct = (bps: number): string => `${(bps / 100).toFixed(1)}%`;

/** The pipeline's gate names are for the receipt and logs, not for a reader. */
export function plainAbstain(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const r = reason.toLowerCase();
  if (r.includes("pool detail missing or invalid")) return "CoinGecko did not return this pool's detail on this attempt";
  if (r.includes("passed verification")) return "the analyst's answer did not pass the evidence check on this attempt";
  if (r.includes("analyst returned no valid answer")) return "the model did not return a usable answer";
  if (r.startsWith("llm:")) return "no model was available";
  if (r.startsWith("credits:")) return "the monthly data budget was too low";
  if (r.startsWith("dedupe:")) return "both rules already have an open call for this pool";
  if (r.includes("a pasted pool is never sealed")) return "a pasted pool is not sealed to the public record";
  if (r.startsWith("completeness:")) return "the pool's evidence was incomplete";
  return null;
}

function securityReason(code: SecurityBlock, s: Security): Reason {
  switch (code) {
    case "MINT_AUTHORITY_ACTIVE":
      return { code, kind: "security", text: `The mint authority is still active (mint_authority = ${s.mint_authority}): the creator can print more supply.`, source: TOKEN_INFO };
    case "FREEZE_AUTHORITY_ACTIVE":
      return { code, kind: "security", text: `The freeze authority is still active (freeze_authority = ${s.freeze_authority}): the creator can freeze holders' tokens.`, source: TOKEN_INFO };
    case "HONEYPOT_FLAGGED":
      return { code, kind: "security", text: `CoinGecko flags this token as a honeypot (is_honeypot = ${s.is_honeypot}).`, source: TOKEN_INFO };
    case "TOP10_HOLDERS_AT_LEAST_50_PCT":
      return { code, kind: "security", text: `The top 10 holders own ${Number(s.top10_holders_pct).toFixed(1)}% of supply, at or above the ${TOP10_BLOCK_PCT}% limit.`, source: TOKEN_INFO };
    case "SECURITY_DATA_MISSING":
      return { code, kind: "security", text: "CoinGecko did not return the mint authority, the freeze authority or the holder share, and missing security data never passes.", source: TOKEN_INFO };
  }
}

export function explain(r: { rules: readonly ExplainRule[]; security: Security; abstain_reason?: string | null; calibration_k: string }, policy: PolicyKey): Why {
  const p = POLICIES[policy];
  const reasons: Reason[] = [];
  const cleared: string[] = [];
  for (const x of r.rules) {
    if (x.p_bps === null) {
      const plain = plainAbstain(r.abstain_reason);
      reasons.push({ code: "NO_FORECAST", kind: "forecast", text: `${x.rule} has no forecast${plain ? ` because ${plain}` : ""}, and a missing forecast never passes.`, source: FORECAST });
      continue;
    }
    if (x.p_bps / 100 < p.threshold_pct) {
      const raw = x.raw_p_bps === null ? "" : ` The analyst said ${pct(x.raw_p_bps)}; it is pulled toward the base rate ${pct(x.b1_bps)} with K = ${r.calibration_k}.`;
      reasons.push({ code: "BELOW_THRESHOLD", kind: "forecast", text: `${x.rule} is ${pct(x.p_bps)}, below the ${p.name} limit of ${p.threshold_pct}%.${raw}`, source: FORECAST });
    } else {
      cleared.push(`${x.rule} ${pct(x.p_bps)} clears the ${p.name} limit of ${p.threshold_pct}%`);
    }
    if (x.decision !== "call") {
      reasons.push({ code: "GATE_BLOCKED", kind: "gate", text: `${x.rule} was held back by the checks before sealing${x.failures.length ? `: ${x.failures.join(", ")}` : ` (${x.decision})`}.`, source: "Tailcall verifier and skeptic gates" });
    }
  }
  for (const b of r.security.blocks) reasons.push(securityReason(b, r.security));
  if (r.security.blocks.length === 0) {
    cleared.push(`no token security block: mint authority ${r.security.mint_authority}, freeze authority ${r.security.freeze_authority}, honeypot flag ${r.security.is_honeypot}, top 10 holders ${Number(r.security.top10_holders_pct).toFixed(1)}% (limit ${TOP10_BLOCK_PCT}%)`);
  }
  const decision = reasons.length === 0 ? "PASS" : "BLOCK";
  return {
    decision,
    headline: decision === "PASS" ? `Policy pass at ${p.name}: every check cleared.` : `Blocked at ${p.name}: ${reasons.length} reason${reasons.length === 1 ? "" : "s"}.`,
    reasons,
    cleared,
  };
}

export function explainAll(r: Parameters<typeof explain>[0]): Record<PolicyKey, Why> {
  return { conservative: explain(r, "conservative"), balanced: explain(r, "balanced"), speculative: explain(r, "speculative") };
}
