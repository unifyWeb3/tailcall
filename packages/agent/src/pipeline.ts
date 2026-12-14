// One candidate through the agent (section 7): base evidence → cheap pre-gates → planner (bounded)
// → featurizer → analyst → verifier (one regeneration) → skeptic → refresh every item and
// re-verify on the fresh copies (D41) → gates → decisions and a card. Fails closed at each stage;
// an LLM failure degrades to an evidence-only card or an abstention, never a guess.
import { chooseT0, claimIdsOf, RULE_SPECS, RULES } from "@tailcall/core";
import type { Clock } from "@tailcall/data";
import { CARD_ATTRIBUTION, CARD_VERSION, type Card, type CardClaim, type CardFeature, type CardRuleDecision } from "./card.js";
import { BASE_NAMES, EXTRA_NAMES, PLANNER_MAX_EXTRAS, type EvidenceName, type ExtraName } from "./endpoints.js";
import { fetchAll, oldestFetchMs, type EvidenceDeps, type EvidenceItem, type EvidenceSet } from "./evidenceSet.js";
import { featurize, scalarAt, type Feature } from "./featurizer.js";
import { evaluateGates, universeFailures, type GateResult } from "./gates.js";
import type { JsonMode, LlmClient } from "./llm.js";
import { modelIdHashHex } from "./models.js";
import { calibrate, CALIBRATION_K_OFF_E4 } from "./calibration.js";
import { combineRuns, DEFAULT_ENSEMBLE_RUNS, minPassingRuns, type AnalystRun, type RuleEnsemble } from "./ensemble.js";
import { analystSchema, plannerSchema, skepticSchema, type AnalystOutput, type RuleName, type SkepticOutput } from "./llmSchemas.js";
import { analystPrompt, plannerPrompt, PROMPT_VERSION, skepticPrompt } from "./prompts.js";
import { fillSlots } from "./slots.js";
import { runStep } from "./steps.js";
import { sanitizeUntrusted } from "./untrusted.js";
import { findNumerals, verifyAll, type Verification } from "./verifier.js";

export interface Candidate {
  readonly pool: string;
  readonly baseToken: string;
  readonly dex: string | null;
  readonly source: "new_pools" | "trending_pools" | "user_check" | "other";
}

export interface CallDecision {
  readonly rule: RuleName;
  readonly ruleId: number;
  readonly pBps: number;
  readonly decidedAtMs: number;
  readonly t0: number;
  readonly horizonTs: number;
  readonly gates: GateResult;
  /** Each analyst run's p_bps for this rule, and max − min. */
  readonly pRuns: readonly number[];
  readonly spreadBps: number;
  /** Descriptor of the model that produced the sealed p, and its sha256 (model_id_hash, D68). */
  readonly model: string;
  readonly modelIdHash: string;
  /** D70: the analyst's p before calibration, the B1 used, and K (1e-4 units). pBps is sealed. */
  readonly rawPBps: number;
  readonly b1Bps: number;
  readonly calibrationKE4: number;
  /** Claim template ids sealed in the call bytes (D80; docs/CLAIM_REGISTRY.md). */
  readonly claimIds: readonly number[];
}

export interface Abstention {
  readonly stage: string;
  readonly reason: string;
}

export interface PipelineDeps {
  readonly evidence: EvidenceDeps;
  readonly llm: LlmClient | null;
  readonly llmMode: JsonMode;
  readonly clock: Clock;
  readonly rules: readonly RuleName[];
  readonly mode: Card["mode"];
  /** CALIBRATION_K in 1e-4 units (D70); default 10000 = off. Not applied in probe mode. */
  readonly calibrationKE4?: number;
  /** B1 for the rule at decision time (D70); default 5000. Logged with every call. */
  readonly b1Bps?: (rule: RuleName) => number;
  /** "constant": probe mode (D67), p = CONSTANT_P_BPS for every rule, no LLM. Default "llm". */
  readonly forecaster?: "llm" | "constant";
  /** Parallel analyst runs per round (ENSEMBLE_RUNS; default 1, D60). */
  readonly analystRuns?: number;
  readonly dataLabel: Card["data_label"];
  headroom(): number | undefined;
  hasOpenCall(pool: string, rule: RuleName): boolean;
  /** null while the LP coverage list is not frozen (shadow). */
  lpDexListed(dex: string | null): boolean | null;
  readonly signal?: AbortSignal;
}

export interface PipelineResult {
  readonly card: Card;
  /** True when the evidence was fetched again before the gates. */
  readonly refreshed?: boolean;
  readonly calls: readonly CallDecision[];
  readonly abstentions: readonly Abstention[];
  /** Round 1 had a passing majority; null when no analyst run answered. */
  readonly firstPassGrounded: boolean | null;
  /** Per analyst round: runs that answered and runs that passed verification (C2 first-pass rate). */
  readonly rounds: readonly GroundingRound[];
  /** Runs that failed verification or the schema. Logged only; never on the card or in p. */
  readonly failedRuns: readonly FailedRun[];
  readonly llmCalls: number;
  /**
   * How far each open rule got once the analyst stage was reached (aggregate counts for the data
   * report: grounding-failure and skeptic-veto rates per rule). Absent when the candidate stopped
   * before the analyst.
   */
  readonly ruleTally?: readonly RuleTally[];
}

export interface RuleTally {
  readonly rule: RuleName;
  /** analyst_fail: no valid, single-model answer; grounding_fail: the verifier rejected the runs. */
  readonly outcome: "analyst_fail" | "grounding_fail" | "skeptic_veto" | "gate_fail" | "call";
  readonly skepticReviewed: boolean;
}

export interface GroundingRound {
  readonly round: number;
  /** Runs that returned an answer (transport failures excluded). */
  readonly answered: number;
  readonly passed: number;
}

export interface FailedRun {
  readonly round: number;
  readonly reasons: readonly string[];
}

const isTransport = (e: string): boolean => e.startsWith("HTTP") || e === "timeout" || e.startsWith("network") || e.startsWith("all models failed");

/**
 * Evidence older than this at the decision is fetched again before the gates. The registered rule
 * is 120 s before the commit is sent; this leaves 60 s for building and sending it.
 */
export const REFRESH_AFTER_MS = 60_000;

/** The probe forecaster's probability for every rule (D67). */
export const CONSTANT_P_BPS = 5000;

const ANALYST_MAX_TOKENS = 1500;
const PLANNER_MAX_TOKENS = 300;
const SKEPTIC_MAX_TOKENS = 600;

function untrustedOf(set: EvidenceSet): { name: string | null; symbol: string | null } {
  const ti = set.get("token_info");
  if (!ti || !ti.valid) return { name: null, symbol: null };
  const n = scalarAt(ti.json, "/data/attributes/name");
  const s = scalarAt(ti.json, "/data/attributes/symbol");
  return { name: n === null ? null : sanitizeUntrusted(n), symbol: s === null ? null : sanitizeUntrusted(s) };
}

function cardFeatures(features: readonly Feature[], set: EvidenceSet): CardFeature[] {
  const ev = (n: EvidenceName): { name: string; evidence_id: string; fetched_at: string }[] => {
    const it = set.get(n);
    return it ? [{ name: n, evidence_id: it.evidenceId, fetched_at: new Date(it.fetchedAtMs).toISOString() }] : [];
  };
  return features.map((f) => ({ ...f, evidence: "pointer" in f.source ? ev(f.source.evidence) : f.source.derivedFrom.flatMap(ev) }));
}

/** The model writes slots, code fills them. Any text that breaks the no-number rule switches the whole
 *  narrative to a code template; claims keep their code-checked values. Wording only: p, gates and
 *  sealing never depend on this. */
function narrativeOf(summary: string, claims: readonly CardClaim[], features: readonly Feature[]): NonNullable<Card["narrative"]> {
  const s = fillSlots(summary, features);
  const filled = claims.map((c) => ({ c, r: fillSlots(c.text, features) }));
  if (s.ok && filled.every((x) => x.r.ok)) {
    return { summary: s.text, claims: filled.map((x) => ({ ...x.c, text: x.r.ok ? x.r.text : x.c.text })), wording: "model" };
  }
  const names = [...new Set(claims.map((c) => c.feature))].join(", ");
  return { summary: `Forecast drawn from these verified features: ${names}.`, claims: claims.map((c) => ({ ...c, text: `Checked feature ${c.feature}.` })), wording: "template" };
}

function feedbackOf(v: Verification): string[] {
  return [
    ...v.checks.filter((c) => !c.ok).map((c) => `claim "${c.claim.text.slice(0, 80)}" (feature ${c.claim.feature.slice(0, 64)}): ${c.reason}`),
    ...v.ungrounded.map((n) => `the number "${n}" in your text matches no feature value or claim`),
  ];
}

export async function runPipeline(c: Candidate, deps: PipelineDeps): Promise<PipelineResult> {
  const { clock, signal } = deps;
  const nowSec = (): number => Math.floor(clock.nowMs() / 1000);
  const abstentions: Abstention[] = [];
  let llmCalls = 0;
  const target = { pool: c.pool, baseToken: c.baseToken };
  const base: Card = {
    v: CARD_VERSION,
    data_label: deps.dataLabel,
    mode: deps.mode,
    generated_at: new Date(clock.nowMs()).toISOString(),
    prompt_version: PROMPT_VERSION,
    model: null,
    pool: c.pool,
    dex: c.dex,
    source: c.source,
    token_untrusted: { name: null, symbol: null },
    status: "abstain",
    abstain_reason: null,
    calls: [],
    rules: [],
    features: [],
    narrative: null,
    grounding: { first_pass: null, final: null, rounds: [], rejected: [] },
    attribution: CARD_ATTRIBUTION,
  };
  const abstain = (stage: string, reason: string, set?: EvidenceSet, features?: readonly Feature[]): PipelineResult => {
    abstentions.push({ stage, reason });
    const card: Card = {
      ...base,
      generated_at: new Date(clock.nowMs()).toISOString(),
      token_untrusted: set ? untrustedOf(set) : base.token_untrusted,
      abstain_reason: `${stage}: ${reason}`,
      features: set && features ? cardFeatures(features, set) : [],
    };
    return { card, calls: [], abstentions, firstPassGrounded: null, rounds: [], failedRuns: [], llmCalls };
  };

  // 1. Cheap checks before spending credits or LLM time.
  const openRules = deps.rules.filter((r) => !deps.hasOpenCall(c.pool, r));
  if (openRules.length === 0) return abstain("dedupe", "every rule already has an open call for this pool");
  const h = deps.headroom();
  if (h === undefined || h < 0.2) return abstain("credits", "monthly credit headroom under 20% or unknown");

  // D84: a pasted pool may be checked, never sealed.
  if (c.source === "user_check" && deps.mode === "live") return abstain("universe", "a pasted pool is never sealed");

  // 2. Base evidence and universe pre-gate (t0 estimated from now).
  const set0 = await fetchAll(deps.evidence, BASE_NAMES, target, signal);
  const pre = universeFailures(set0, Number(chooseT0(BigInt(nowSec()))), c.source);
  if (pre.length) return abstain("universe", pre.join("; "), set0, featurize(set0, nowSec(), c.pool));
  const invalidBase = BASE_NAMES.filter((n) => !set0.get(n)?.valid);
  if (invalidBase.length) return abstain("completeness", `${invalidBase.join(", ")} invalid`, set0, featurize(set0, nowSec(), c.pool));

  // 3–5. The forecast: the LLM steps (planner, analyst, verifier, skeptic), or the constant
  //      forecaster of probe mode (D67), which runs no model and no LLM-dependent gate.
  type Forecast = {
    set1: Map<EvidenceName, EvidenceItem>;
    f1: readonly Feature[];
    analyst: AnalystOutput;
    verification: Verification;
    perRule: readonly RuleEnsemble[];
    verdicts: SkepticOutput["verdicts"];
    firstPass: boolean | null;
    rounds: GroundingRound[];
    failedRuns: FailedRun[];
    grounding0: { first_pass: boolean | null; rounds: GroundingRound[]; rejected: string[] };
    /** Descriptor of the model that produced the sealed p (D68). */
    model: string;
  };
  const constantForecast = (): Forecast => {
    const set1 = new Map<EvidenceName, EvidenceItem>(set0);
    return {
      set1,
      f1: featurize(set1, nowSec(), c.pool),
      analyst: { calls: openRules.map((rule) => ({ rule, p_bps: CONSTANT_P_BPS })), claims: [], summary: "" },
      verification: { checks: [], ungrounded: [], grounded: true },
      perRule: openRules.map((rule) => ({ rule, pBps: CONSTANT_P_BPS, runs: [CONSTANT_P_BPS], spreadBps: 0 })),
      verdicts: [],
      firstPass: null,
      rounds: [],
      failedRuns: [],
      grounding0: { first_pass: null, rounds: [], rejected: [] },
      model: `constant-${CONSTANT_P_BPS}`,
    };
  };
  const llmForecast = async (): Promise<Forecast | PipelineResult> => {
    if (!deps.llm) {
      const r = abstain("llm", "no LLM configured", set0, featurize(set0, nowSec(), c.pool));
      return { ...r, card: { ...r.card, status: "evidence_only" } };
    }
    // One forward-only session of the fallback chain per candidate (D68).
    const llm = deps.llm.session();

    // 3. Planner: up to K extra allowlisted fetches; failure means no extras, not no call.
    const set1 = new Map<EvidenceName, EvidenceItem>(set0);
    const f0 = featurize(set0, nowSec(), c.pool);
    const plan = await runStep(llm, deps.llmMode, "planner", plannerPrompt(f0, openRules), plannerSchema, PLANNER_MAX_TOKENS, signal);
    llmCalls++;
    const extras: ExtraName[] = [];
    if (plan.ok) {
      for (const r of plan.value.requests) {
        const n = r.name as ExtraName;
        if (EXTRA_NAMES.includes(n) && !extras.includes(n) && extras.length < PLANNER_MAX_EXTRAS) extras.push(n);
      }
    } else {
      abstentions.push({ stage: "planner", reason: `planner failed (${plan.error}); no extra evidence` });
    }
    for (const [k, v] of await fetchAll(deps.evidence, extras, target, signal)) set1.set(k, v);
    const f1 = featurize(set1, nowSec(), c.pool);

    // 4. Analyst (D57, D60): `runs` parallel runs on the same prompt (default 1). Only runs that pass
    //    the verifier count; a majority must pass (1 of 1, 2 of 3), else one retry round with the
    //    failures fed back, then the grounding gate fails. Rounds are not pooled.
    const runs = deps.analystRuns ?? DEFAULT_ENSEMBLE_RUNS;
    let feedback: readonly string[] = [];
    const rounds: GroundingRound[] = [];
    const failedRuns: FailedRun[] = [];
    let chosenRun: AnalystRun | undefined;
    let perRule: readonly RuleEnsemble[] = [];
    let mixedModels = false;
    for (let round = 1; round <= 2; round++) {
      const prompt = analystPrompt(f1, openRules, feedback);
      const results = await Promise.all(Array.from({ length: runs }, () => runStep(llm, deps.llmMode, "analyst", prompt, analystSchema, ANALYST_MAX_TOKENS, signal)));
      llmCalls += results.length;
      const answers: AnalystRun[] = [];
      let answered = 0;
      for (const r of results) {
        if (r.ok) {
          answered++;
          const run = { value: r.value, verification: verifyAll(r.value.claims, r.value.summary, set1, f1), model: r.descriptor };
          answers.push(run);
          if (!run.verification.grounded) failedRuns.push({ round, reasons: feedbackOf(run.verification) });
        } else if (!isTransport(r.error)) {
          answered++;
          failedRuns.push({ round, reasons: [`your answer was not valid: ${r.error}`] });
        }
      }
      const combined = combineRuns(answers, openRules, runs);
      rounds.push({ round, passed: combined.passing, answered });
      if (combined.ok) {
        chosenRun = answers[combined.chosen];
        perRule = combined.perRule;
        // The sealed p must come from one model (D68): parallel runs that fell back to different
        // models cannot be combined.
        mixedModels = new Set(answers.filter((a) => a.verification.grounded).map((a) => a.model ?? "")).size > 1;
        break;
      }
      // Feed back the problems of the failing answer with the fewest of them.
      const thisRound = failedRuns.filter((f) => f.round === round).sort((a, b) => a.reasons.length - b.reasons.length);
      feedback = thisRound[0]?.reasons ?? ["give a p_bps for every rule"];
      if (answered === 0) break;
    }
    const firstPass: boolean | null = rounds[0] && rounds[0].answered > 0 ? rounds[0].passed >= minPassingRuns(runs) : null;
    const grounding0 = { first_pass: firstPass, rounds, rejected: [] as string[] };
    const evidenceOnly = (reason: string, outcome: "analyst_fail" | "grounding_fail"): PipelineResult => {
      const res = abstain("grounding", reason, set1, f1);
      const ruleTally = openRules.map((rule) => ({ rule, outcome, skepticReviewed: false }));
      return { ...res, card: { ...res.card, status: "evidence_only", grounding: { ...grounding0, final: false } }, firstPassGrounded: firstPass, rounds, failedRuns, ruleTally };
    };
    if (rounds.every((r) => r.answered === 0)) return evidenceOnly("analyst returned no valid answer", "analyst_fail");
    if (!chosenRun) return evidenceOnly(`fewer than ${minPassingRuns(runs)} of ${runs} analyst runs passed verification, after one retry`, "grounding_fail");
    if (mixedModels) return evidenceOnly("the passing analyst runs came from more than one model", "analyst_fail");
    const model = chosenRun.model;
    if (!model) return evidenceOnly("the analyst run names no model", "analyst_fail");
    const verification = chosenRun.verification;
    // What is published and what the skeptic sees: the chosen passing run's claims and summary,
    // with the sealed p (median of the passing runs) per rule.
    const analyst: AnalystOutput = { ...chosenRun.value, calls: perRule.map((e) => ({ rule: e.rule, p_bps: e.pBps })) };

    // 5. Skeptic: per-rule veto. No verdict means the skeptic gate fails.
    const sk = await runStep(llm, deps.llmMode, "skeptic", skepticPrompt(f1, analyst), skepticSchema, SKEPTIC_MAX_TOKENS, signal);
    llmCalls++;
    const verdicts: SkepticOutput["verdicts"] = sk.ok ? sk.value.verdicts : [];
    if (!sk.ok) abstentions.push({ stage: "skeptic", reason: `skeptic failed (${sk.error})` });
    return { set1, f1, analyst, verification, perRule, verdicts, firstPass, rounds, failedRuns, grounding0, model };
  };
  const constant = deps.forecaster === "constant";
  const fc = constant ? constantForecast() : await llmForecast();
  if ("card" in fc) return fc;
  const { set1, f1, analyst, verification, perRule, verdicts, firstPass, rounds, failedRuns, grounding0, model } = fc;
  const modelIdHash = modelIdHashHex(model);

  // 6. If any item is older than REFRESH_AFTER_MS, refresh every item and re-verify the same claims
  //    and numerals on the fresh copies (D41/D54); otherwise the verified set is fresh enough and
  //    is used as is. The freshness gate checks whichever set is used.
  const oldest = oldestFetchMs(set1) ?? 0;
  const refreshed = clock.nowMs() - oldest > REFRESH_AFTER_MS;
  const set2: EvidenceSet = refreshed ? await fetchAll(deps.evidence, [...set1.keys()], target, signal) : set1;
  const decidedAtMs = clock.nowMs();
  const f2 = refreshed ? featurize(set2, Math.floor(decidedAtMs / 1000), c.pool) : f1;
  const v2 = refreshed ? verifyAll(analyst.claims, analyst.summary, set2, f2) : verification;
  const t0 = Number(chooseT0(BigInt(Math.floor(decidedAtMs / 1000))));
  // D80: the template ids of the claims verified on the evidence the call is decided on.
  const claimIds = claimIdsOf(v2.checks.filter((x) => x.ok).map((x) => x.claim.feature));

  // 7. Gates per rule.
  const calls: CallDecision[] = [];
  const rules: CardRuleDecision[] = [];
  const ruleTally: RuleTally[] = [];
  for (const rule of openRules) {
    const call = analyst.calls.find((x) => x.rule === rule);
    const verdict = verdicts.find((x) => x.rule === rule);
    const gates = evaluateGates({
      rule,
      sendAtMs: decidedAtMs,
      t0,
      set: set2,
      source: c.source,
      grounded: v2.grounded,
      verifiedClaims: v2.checks.filter((x) => x.ok).length,
      skepticVeto: verdict?.veto,
      headroom: deps.headroom(),
      hasOpenCall: deps.hasOpenCall(c.pool, rule),
      lpDexListed: rule === "LP_HOLD_1H" ? deps.lpDexListed(c.dex) : null,
      llmGates: !constant,
    });
    const failures = [...(call ? [] : ["analyst gave no probability for this rule"]), ...gates.failures.map((f) => `${f.gate}: ${f.reason}`)];
    const reason = verdict ? (findNumerals(verdict.reason).length === 0 ? sanitizeUntrusted(verdict.reason) : "(withheld: contained numbers)") : null;
    const ens = perRule.find((e) => e.rule === rule);
    const pRuns = ens?.runs ?? [];
    const spreadBps = ens?.spreadBps ?? 0;
    rules.push({ rule, decision: call && gates.pass ? "call" : "no_call", p_bps: call?.p_bps ?? null, p_runs: pRuns, spread_bps: ens ? spreadBps : null, failures, skeptic: verdict ? { veto: verdict.veto, reason } : null });
    ruleTally.push({
      rule,
      outcome: call && gates.pass ? "call" : verdict?.veto === true ? "skeptic_veto" : !v2.grounded ? "grounding_fail" : "gate_fail",
      skepticReviewed: verdict !== undefined,
    });
    if (call && gates.pass) {
      const ruleId = RULES[rule];
      const kE4 = constant ? CALIBRATION_K_OFF_E4 : (deps.calibrationKE4 ?? CALIBRATION_K_OFF_E4);
      // B1 is logged even while calibration is off, so the effect of a K can be recomputed later.
      const b1 = deps.b1Bps?.(rule) ?? 5000;
      const sealedP = calibrate(call.p_bps, b1, kE4);
      calls.push({ rule, ruleId, pBps: sealedP, decidedAtMs, t0, horizonTs: t0 + RULE_SPECS[ruleId].horizonSecs, gates, pRuns, spreadBps, model, modelIdHash, rawPBps: call.p_bps, b1Bps: b1, calibrationKE4: kE4, claimIds });
    } else {
      for (const f of failures) abstentions.push({ stage: `gate:${rule}`, reason: f });
    }
  }

  const claims: CardClaim[] = v2.checks
    .filter((x) => x.ok && x.feature !== null)
    .map((x) => {
      const f = x.feature as Feature;
      const source: CardClaim["source"] =
        "pointer" in f.source
          ? { evidence: f.source.evidence, evidence_id: set2.get(f.source.evidence)?.evidenceId ?? "", pointer: f.source.pointer }
          : { derived: f.source.formula, inputs: [...f.source.derivedFrom] };
      return { text: x.claim.text, feature: f.name, kind: f.kind, source, value: x.actual ?? "", comparator: x.claim.comparator, asserted_value: x.claim.asserted_value };
    });
  const card: Card = {
    ...base,
    generated_at: new Date(decidedAtMs).toISOString(),
    token_untrusted: untrustedOf(set2),
    status: calls.length ? "call" : v2.grounded ? "no_call" : "evidence_only",
    model,
    calls: calls.map((x) => ({ rule: x.rule, p_bps: x.pBps, raw_p_bps: x.rawPBps, p_runs: x.pRuns, spread_bps: x.spreadBps, t0: x.t0, horizon_ts: x.horizonTs, gates_ran: x.gates.ran, gates_passed: x.gates.passed })),
    rules,
    features: cardFeatures(f2, set2),
    narrative: v2.grounded && !constant ? narrativeOf(analyst.summary, claims, f2) : null,
    // Only the chosen (passing) run's re-verification on fresh evidence can add rejections here.
    grounding: { ...grounding0, final: v2.grounded, rejected: v2.grounded ? [] : feedbackOf(v2) },
  };
  return { card, calls, abstentions, firstPassGrounded: firstPass, rounds, failedRuns, llmCalls, refreshed, ruleTally };
}
