// Prompts for the three LLM steps. Numbers reach the model only as code-computed features with
// their source. Attacker-controlled text (token name, symbol, socials) never reaches a model: a
// live measurement showed a hostile name inside a sanitized <untrusted_data> block still shifted
// the forecast (D55). It appears only on the card, sanitized. Versioned: the version
// string goes into every card, so a prompt change is visible in the record.
import { EXTRA_ENDPOINTS, EXTRA_NAMES, PLANNER_MAX_EXTRAS } from "./endpoints.js";
import type { Feature } from "./featurizer.js";
import type { AnalystOutput, RuleName } from "./llmSchemas.js";

export const PROMPT_VERSION = "m2-2026-12-14-slots";

export const RULE_TEXT: Record<RuleName, string> = {
  LP_HOLD_1H: "LP_HOLD_1H: YES if liquidity providers remove less than USD 5,000 in total (gross; adds do not offset) from the pool in the hour after t0.",
  NO_CRASH_1H: "NO_CRASH_1H: YES if the lowest one-minute candle low in the hour after t0 stays at or above half of the close of the last complete candle before t0.",
};

export function featureTable(features: readonly Feature[]): string {
  const rows = features.map((f) => JSON.stringify({ name: f.name, kind: f.kind, value: f.value, unit: f.unit, source: "pointer" in f.source ? `${f.source.evidence} ${f.source.pointer}` : `derived: ${f.source.formula}` }));
  return `<features>\n${rows.join("\n")}\n</features>`;
}

const COMMON = [
  "You are part of Tailcall, an agent that publishes calibrated probabilities about small Solana DEX pools.",
  "You see only numbers and categories that code read from the data; token names and other creator-written text are withheld on purpose.",
  "Numbers come only from <features>, which code computed from Coingecko data. Never compute, estimate or invent a number.",
  "Return only one JSON object matching the schema. No prose outside it.",
].join("\n");

export function plannerPrompt(features: readonly Feature[], rules: readonly RuleName[]): { system: string; user: string } {
  const menu = EXTRA_NAMES.map((n) => `- ${n}: ${EXTRA_ENDPOINTS[n].describe}`).join("\n");
  return {
    system: `${COMMON}\nYou choose which extra read-only evidence to fetch before the forecast. You may pick up to ${PLANNER_MAX_EXTRAS} names from the menu, each at most once, or none. You cannot fetch anything else.`,
    user: `Rules to forecast:\n${rules.map((r) => RULE_TEXT[r]).join("\n")}\n\nMenu:\n${menu}\n\n${featureTable(features)}`,
  };
}

export function analystPrompt(
  features: readonly Feature[],
  rules: readonly RuleName[],
  feedback: readonly string[] = [],
): { system: string; user: string } {
  return {
    system: [
      COMMON,
      "You are the analyst. For each rule give p_bps: your probability, in basis points (100..9900), that the rule resolves YES.",
      "Then give 2 to 6 claims supporting the forecast. Each claim is about exactly one feature: feature = its name, asserted_value = its value exactly as shown, comparator eq, tolerance \"0\".",
      "A claim may instead bound a number: comparator gte or lte with asserted_value a number the feature meets.",
      "In summary and in each claim's text, write no digits, no %, no $, no addresses and no dates. Where you need a number, write a slot {{feature_name}} using a name from <features>; code fills in the value. Do not use the words all, entire, every, none or whole about amounts.",
      "summary: at most 3 short plain sentences on why.",
    ].join("\n"),
    user: [
      `Rules (t0 is a few minutes from now; the window is the hour after t0):\n${rules.map((r) => RULE_TEXT[r]).join("\n")}`,
      featureTable(features),
      feedback.length ? `Your previous answer failed verification. Fix these and answer again:\n${feedback.map((f) => `- ${f}`).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

export function skepticPrompt(features: readonly Feature[], analyst: AnalystOutput): { system: string; user: string } {
  const rules = analyst.calls.map((c) => c.rule);
  return {
    system: [
      COMMON,
      "You are the skeptic. Try to falsify each forecast: look for evidence the analyst ignored or misread, and for a probability that the features do not support.",
      "p_bps is the probability that the rule resolves YES (10000 = certain YES, 100 = almost certain NO). A low p_bps forecasts NO: evidence against YES supports a low p_bps, it does not contradict it.",
      "Veto a rule only for a concrete, evidence-based reason (for example a feature that contradicts the forecast, or data too thin to forecast). Do not veto for mere uncertainty.",
      "reason: one plain sentence without numbers.",
    ].join("\n"),
    user: [
      `Rules:\n${rules.map((r) => RULE_TEXT[r]).join("\n")}`,
      featureTable(features),
      `<analyst_forecast>\n${JSON.stringify({ calls: analyst.calls, claims: analyst.claims.map((c) => ({ text: c.text, feature: c.feature })), summary: analyst.summary }).replace(/</g, "\\u003c")}\n</analyst_forecast>`,
    ].join("\n\n"),
  };
}
