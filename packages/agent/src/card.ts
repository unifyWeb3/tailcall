// The card: what a published call (or a no-call) shows. Every number in it is a feature value
// with its source or a verified claim; the narrative appears only when fully grounded.
// Cards hold Coingecko-derived values, so they live in the private store and are purged after
// 24 h (terms-safe mode); never commit a live card.
import { API_ATTRIBUTION, ONCHAIN_ATTRIBUTION } from "@tailcall/core";
import type { Feature } from "./featurizer.js";
import type { RuleName } from "./llmSchemas.js";

export const CARD_VERSION = 2;

export interface CardCall {
  readonly rule: RuleName;
  /** The sealed p: the raw p after CALIBRATION_K (D70); equal to raw_p_bps while K = 1. */
  readonly p_bps: number;
  /** Median of the verifier-passing analyst runs, before calibration. */
  readonly raw_p_bps: number;
  readonly p_runs: readonly number[];
  readonly spread_bps: number;
  readonly t0: number;
  readonly horizon_ts: number;
  readonly gates_ran: number;
  readonly gates_passed: number;
}

export interface CardRuleDecision {
  readonly rule: RuleName;
  readonly decision: "call" | "no_call";
  readonly p_bps: number | null;
  readonly p_runs: readonly number[];
  readonly spread_bps: number | null;
  readonly failures: readonly string[];
  readonly skeptic: { readonly veto: boolean; readonly reason: string | null } | null;
}

export interface CardFeature extends Feature {
  readonly evidence: readonly { readonly name: string; readonly evidence_id: string; readonly fetched_at: string }[];
}

export interface CardClaim {
  readonly text: string;
  readonly feature: string;
  readonly kind: "numeric" | "categorical" | "temporal";
  /** Raw features: evidence name, store id and pointer. Derived: inputs and formula. */
  readonly source: { readonly evidence: string; readonly evidence_id: string; readonly pointer: string } | { readonly derived: string; readonly inputs: readonly string[] };
  readonly value: string;
  readonly comparator: "eq" | "gte" | "lte";
  readonly asserted_value: string;
}

export interface Card {
  readonly v: typeof CARD_VERSION;
  readonly data_label: "LIVE COINGECKO DATA" | "SYNTHETIC FIXTURE";
  readonly mode: "shadow" | "live" | "sample" | "probe";
  readonly generated_at: string;
  readonly prompt_version: string;
  readonly model: string | null;
  readonly pool: string;
  readonly dex: string | null;
  readonly source: string;
  /** Attacker-controlled strings, sanitized; display as plain text only. */
  readonly token_untrusted: { readonly name: string | null; readonly symbol: string | null };
  readonly status: "call" | "no_call" | "evidence_only" | "abstain";
  readonly abstain_reason: string | null;
  readonly calls: readonly CardCall[];
  readonly rules: readonly CardRuleDecision[];
  readonly features: readonly CardFeature[];
  readonly narrative: { readonly summary: string; readonly claims: readonly CardClaim[]; readonly wording: "model" | "template" } | null;
  /**
   * rounds: per analyst round, runs answered and runs passing (counts only; a failed run's text
   * never reaches the card). rejected: the chosen passing run's claims that failed again on fresh
   * evidence, if any.
   */
  readonly grounding: {
    readonly first_pass: boolean | null;
    readonly final: boolean | null;
    readonly rounds: readonly { readonly round: number; readonly answered: number; readonly passed: number }[];
    readonly rejected: readonly string[];
  };
  readonly attribution: readonly { readonly text: string; readonly href: string }[];
}

export const CARD_ATTRIBUTION = [ONCHAIN_ATTRIBUTION, API_ATTRIBUTION];
