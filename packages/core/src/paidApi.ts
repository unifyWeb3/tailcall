// The paid API's response contract (build prompt section 11; docs/TERMS.md, Coingecko team input
// 2026-12-05). A response carries our own call and outcome only: it is built by copying an explicit
// allowlist of our own fields, so a Coingecko field handed in by mistake (a feature value, a token
// name, a payload) cannot pass through. This module is pure: it cannot fetch anything, so the API
// cannot proxy a request to Coingecko through it. Every response carries the attribution field and
// header. apps/api (M6) must build every response body through `paidCallBody`.
import { ATTRIBUTION_FIELD } from "./attribution.js";
import type { RuleName } from "./rules.js";
import type { UnresolvableCode } from "./scoring.js";

/** Our own call and outcome. None of these is a Coingecko value. */
export interface OwnCall {
  readonly call_id: string;
  readonly rule: RuleName;
  /** The Solana pool address the call is about (a public on-chain address; resolution parameter). */
  readonly pool: string;
  readonly t0: number;
  readonly horizon_ts: number;
  /** Our probability, basis points. */
  readonly p_bps: number;
  /** Bit masks of the gates that ran and passed (our own decision record). */
  readonly gates_ran: number;
  readonly gates_passed: number;
  /** Commitment over our own call bytes (docs/HASHING.md section 4), hex. */
  readonly commitment: string;
  readonly commit_signature: string | null;
  readonly status: "SEALED" | "REVEALED" | "RESOLVED" | "UNRESOLVABLE";
  readonly outcome: 0 | 1 | null;
  readonly unresolvable_code: UnresolvableCode | null;
}

/** Fields every view may show. */
const PREVIEW_FIELDS = ["call_id", "rule", "pool", "t0", "horizon_ts", "commitment", "commit_signature", "status", "outcome", "unresolvable_code"] as const;
/** Fields shown only after payment (or after reveal, when everything is free). */
const FULL_FIELDS = [...PREVIEW_FIELDS, "p_bps", "gates_ran", "gates_passed"] as const;

export const PAID_API_FIELDS: readonly string[] = [...FULL_FIELDS, "attribution", "notice"];

export const ATTRIBUTION_HEADER = "X-Data-Attribution";
export const ATTRIBUTION_HEADER_VALUE = "Powered by Coingecko API; on-chain data provided by GeckoTerminal";

export type PaidView = "preview" | "full";

export type PaidCallBody = Partial<Pick<OwnCall, (typeof FULL_FIELDS)[number]>> & typeof ATTRIBUTION_FIELD;

/**
 * Builds a response body by copying only allowlisted own fields. Extra properties on the input
 * (for example a whole card with Coingecko feature values) are dropped, never copied.
 */
export function paidCallBody(call: OwnCall, view: PaidView): PaidCallBody {
  const fields = view === "full" ? FULL_FIELDS : PREVIEW_FIELDS;
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f] = call[f];
  return { ...(out as Partial<OwnCall>), ...ATTRIBUTION_FIELD };
}

export function paidCallHeaders(): Readonly<Record<string, string>> {
  return { [ATTRIBUTION_HEADER]: ATTRIBUTION_HEADER_VALUE, "Content-Type": "application/json; charset=utf-8" };
}

/** Throws when a response body has a top-level field outside the allowlist. For apps/api tests. */
export function assertOwnFieldsOnly(body: Readonly<Record<string, unknown>>): void {
  const extra = Object.keys(body).filter((k) => !PAID_API_FIELDS.includes(k));
  if (extra.length) throw new Error(`paid API body has fields outside the allowlist: ${extra.join(", ")}`);
}
