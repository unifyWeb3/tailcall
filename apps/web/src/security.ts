// Token-security gates on the guardrail (D91). Four facts about the base token, all read through the
// CoinGecko on-chain token-info endpoint (mint and freeze authority, honeypot flag, top-10 holder
// share). Any one of them blocks the swap guardrail whatever the probabilities say, under every risk
// policy. Missing data never passes: if an authority or the holder share is unknown the guardrail
// blocks and says so. `is_honeypot: "unknown"` is CoinGecko's normal answer for most tokens, so only an
// explicit yes blocks. The same rules are mirrored in apps/web/public/verify-core.js, which recomputes
// them from the receipt without trusting this file.
export const TOP10_BLOCK_PCT = 50;

export type SecurityBlock = "MINT_AUTHORITY_ACTIVE" | "FREEZE_AUTHORITY_ACTIVE" | "HONEYPOT_FLAGGED" | "TOP10_HOLDERS_AT_LEAST_50_PCT" | "SECURITY_DATA_MISSING";

export interface SecurityFacts {
  readonly mint_authority: string | null;
  readonly freeze_authority: string | null;
  readonly is_honeypot: string | null;
  readonly top10_holders_pct: string | null;
}

export interface Security extends SecurityFacts {
  readonly blocks: readonly SecurityBlock[];
}

const known = (v: string | null): v is string => v !== null && v !== "";
const authorityActive = (v: string): boolean => v !== "no" && v !== "false";

export function securityBlocks(f: SecurityFacts): SecurityBlock[] {
  const out: SecurityBlock[] = [];
  const top10 = known(f.top10_holders_pct) ? Number(f.top10_holders_pct) : NaN;
  if (!known(f.mint_authority) || !known(f.freeze_authority) || !Number.isFinite(top10)) out.push("SECURITY_DATA_MISSING");
  if (known(f.mint_authority) && authorityActive(f.mint_authority)) out.push("MINT_AUTHORITY_ACTIVE");
  if (known(f.freeze_authority) && authorityActive(f.freeze_authority)) out.push("FREEZE_AUTHORITY_ACTIVE");
  if (f.is_honeypot === "yes" || f.is_honeypot === "true") out.push("HONEYPOT_FLAGGED");
  if (Number.isFinite(top10) && top10 >= TOP10_BLOCK_PCT) out.push("TOP10_HOLDERS_AT_LEAST_50_PCT");
  return out;
}

export function securityOf(features: readonly { readonly name: string; readonly value: string | null }[]): Security {
  const v = (name: string): string | null => features.find((f) => f.name === name)?.value ?? null;
  const facts: SecurityFacts = { mint_authority: v("mint_authority"), freeze_authority: v("freeze_authority"), is_honeypot: v("is_honeypot"), top10_holders_pct: v("top10_holders_pct") };
  return { ...facts, blocks: securityBlocks(facts) };
}
