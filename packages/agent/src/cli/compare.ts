// pnpm llm:compare [--model <id>]... — per model: (1) a strict json_schema probe, (2) RUNS full
// pipeline runs on one identical SYNTHETIC pool (no Coingecko data, no credits). Reports p50 and
// p95 latency per LLM call by step, the spread of the sealed p per rule across the runs, and the
// spread of every analyst answer. Without --model it uses LLM_MODEL from .env exactly as written.
// Writes docs/samples/model-compare-<model>-e<ENSEMBLE_RUNS>.json. Never prints or logs the key.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { deriveSubKeys } from "@tailcall/core";
import { CoingeckoClient, createLogger, CreditLedger, EvidenceStore, loadEnv, openDb, realClock, realRng, writeFileAtomic } from "@tailcall/data";
import { analystSchema, ensembleRunsFrom, LlmClient, modelDescriptor, plannerSchema, skepticSchema, parseLlmConfig, runPipeline, samplePools, SyntheticProvider, type SyntheticPool } from "../index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const env = loadEnv(root, process.env);
const RUNS = Number(process.env["COMPARE_RUNS"] ?? "6");
const argv = process.argv.slice(2);
const models = argv.flatMap((a, i) => (a === "--model" && argv[i + 1] ? [argv[i + 1] as string] : []));
if (models.length === 0) models.push(...(env["LLM_MODELS"] ?? env["LLM_MODEL"] ?? "").split(",").map((m) => m.trim()));

const q = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? null;
};
const range = (xs: number[]): { n: number; min: number | null; max: number | null; spread_bps: number | null } =>
  xs.length ? { n: xs.length, min: Math.min(...xs), max: Math.max(...xs), spread_bps: Math.max(...xs) - Math.min(...xs) } : { n: 0, min: null, max: null, spread_bps: null };

const Answer = z.object({ verdict: z.enum(["ok", "fail"]), count: z.number().int().min(0).max(10) }).strict();

for (const model of models) {
  // The configured id is used exactly as written: a malformed id fails here, loudly.
  let parsed: ReturnType<typeof parseLlmConfig>;
  try {
    // One model at a time, no fallback: measures that model alone.
    const { LLM_MODEL: _single, ...rest } = env;
    parsed = parseLlmConfig({ ...rest, LLM_MODELS: model });
  } catch (e) {
    console.log(JSON.stringify({ model, config_error: e instanceof Error ? e.message : "error" }));
    continue;
  }
  const { config, apiKey } = parsed;
  const exchanges: { purpose: string; latency_ms: number; error: string | null; content: string | null }[] = [];
  const llm = new LlmClient(config, apiKey, (u, i) => fetch(u, i), realClock, (x) => exchanges.push({ purpose: x.purpose, latency_ms: x.latencyMs, error: x.error, content: x.content }));

  const probe = await llm.complete({
    purpose: "probe",
    system: "You return only a JSON object that matches the given schema. No prose.",
    user: 'Return verdict "ok" and count 3.',
    schemaName: "probe",
    schema: z.toJSONSchema(Answer) as Record<string, unknown>,
    maxTokens: 256,
    mode: "json_schema",
  });
  const strict = { http_status: probe.httpStatus, schema_valid: Answer.safeParse(probe.json).success, error: probe.error?.slice(0, 160) ?? null, latency_ms: probe.latencyMs };
  console.error(`${model}: strict json_schema ${JSON.stringify(strict)}`);
  const out: Record<string, unknown> = { run_at: new Date().toISOString(), model, descriptor: modelDescriptor(model), endpoint_host: new URL(config.baseUrl).host, strict_json_schema: strict };

  if (strict.http_status === 200) {
    const work = mkdtempSync(join(tmpdir(), "tailcall-compare-"));
    const db = openDb(join(work, "s.db"));
    try {
      const store = new EvidenceStore(db, join(work, "evidence"), deriveSubKeys(randomBytes(32)), realClock);
      const credits = new CreditLedger(db, realClock);
      credits.saveKeyStatus({ fetchedAtMs: realClock.nowMs(), plan: "synthetic", rpm: 500, monthlyCredit: 500_000, used: 0, remaining: 500_000 });
      const log = createLogger([apiKey], undefined, "warn");
      const sealed: Record<string, number[]> = { LP_HOLD_1H: [], NO_CRASH_1H: [] };
      const statuses: string[] = [];
      const runsPassed: number[] = [];
      const firstPass: (boolean | null)[] = [];
      const pipelineMs: number[] = [];
      exchanges.length = 0;
      for (let i = 0; i < RUNS; i++) {
        const p = samplePools(Math.floor(realClock.nowMs() / 1000))[0] as SyntheticPool;
        const client = new CoingeckoClient({ provider: new SyntheticProvider(realClock, new Map([[p.pool, p]])), store, credits, clock: realClock, rng: realRng, log, rpm: 300, secrets: [apiKey], writeFile: writeFileAtomic });
        const t = realClock.nowMs();
        const r = await runPipeline({ pool: p.pool, baseToken: p.baseToken, dex: p.dex, source: "new_pools" }, {
          evidence: { client, store }, llm, llmMode: "json_schema", clock: realClock, rules: ["LP_HOLD_1H", "NO_CRASH_1H"], mode: "sample", dataLabel: "SYNTHETIC FIXTURE",
          headroom: () => credits.headroom(), hasOpenCall: () => false, lpDexListed: () => null, analystRuns: ensembleRunsFrom(env),
        });
        pipelineMs.push(realClock.nowMs() - t);
        statuses.push(r.card.status);
        runsPassed.push(...r.rounds.map((x) => x.passed));
        firstPass.push(r.firstPassGrounded);
        for (const x of r.card.rules) if (x.p_bps !== null) sealed[x.rule]?.push(x.p_bps);
        console.error(`${model} run ${i + 1}: ${r.card.status} ${JSON.stringify(r.card.rules.map((x) => [x.rule, x.p_bps, x.p_runs]))} ${pipelineMs.at(-1)} ms`);
      }
      // Every schema-valid analyst answer, passing or not: the model's own run-to-run noise.
      const raw: Record<string, number[]> = { LP_HOLD_1H: [], NO_CRASH_1H: [] };
      for (const x of exchanges.filter((e) => e.purpose === "analyst" && e.error === null && e.content)) {
        try {
          const a = analystSchema.safeParse(JSON.parse((x.content as string).slice((x.content as string).indexOf("{"), (x.content as string).lastIndexOf("}") + 1)));
          if (a.success) for (const c of a.data.calls) raw[c.rule]?.push(c.p_bps);
        } catch {
          // not JSON: counted as an error below
        }
      }
      // Schema pass rate over every answer that arrived (transport failures excluded).
      const schemas = { planner: plannerSchema, analyst: analystSchema, skeptic: skepticSchema } as const;
      const schemaPass = (): { answers: number; valid: number; rate: number | null } => {
        let answers = 0;
        let valid = 0;
        for (const x of exchanges) {
          if (x.error !== null && /^(HTTP|timeout|aborted|network)/.test(x.error)) continue;
          const schema = schemas[x.purpose as keyof typeof schemas];
          if (!schema) continue;
          answers++;
          const c = x.content ?? "";
          try {
            if (schema.safeParse(JSON.parse(c.slice(c.indexOf("{"), c.lastIndexOf("}") + 1))).success) valid++;
          } catch {
            // not JSON: invalid
          }
        }
        return { answers, valid, rate: answers ? Math.round((valid / answers) * 1000) / 1000 : null };
      };
      const lat = (purpose?: string): { n: number; p50: number | null; p95: number | null } => {
        const xs = exchanges.filter((e) => e.error === null && (purpose === undefined || e.purpose === purpose)).map((e) => e.latency_ms);
        return { n: xs.length, p50: q(xs, 0.5), p95: q(xs, 0.95) };
      };
      Object.assign(out, {
        data_label: "SYNTHETIC FIXTURE (one pool, identical numbers every run)",
        pipeline_runs: RUNS,
        ensemble_runs: ensembleRunsFrom(env),
        statuses,
        llm_calls: exchanges.length,
        llm_errors: exchanges.filter((e) => e.error !== null).map((e) => e.error?.slice(0, 80)),
        http_429: exchanges.filter((e) => e.error?.startsWith("HTTP 429")).length,
        schema_pass: schemaPass(),
        first_pass_grounded: { runs: firstPass.length, grounded: firstPass.filter((x) => x === true).length },
        latency_ms: { all: lat(), planner: lat("planner"), analyst: lat("analyst"), skeptic: lat("skeptic") },
        pipeline_wall_ms: { p50: q(pipelineMs, 0.5), p95: q(pipelineMs, 0.95), max: Math.max(...pipelineMs) },
        sealed_p_bps: { LP_HOLD_1H: { values: sealed["LP_HOLD_1H"], ...range(sealed["LP_HOLD_1H"] ?? []) }, NO_CRASH_1H: { values: sealed["NO_CRASH_1H"], ...range(sealed["NO_CRASH_1H"] ?? []) } },
        analyst_answers_p_bps: { LP_HOLD_1H: range(raw["LP_HOLD_1H"] ?? []), NO_CRASH_1H: range(raw["NO_CRASH_1H"] ?? []) },
        passing_runs_per_round: runsPassed,
      });
    } finally {
      db.close();
      rmSync(work, { recursive: true, force: true });
    }
  }
  mkdirSync(join(root, "docs", "samples"), { recursive: true });
  writeFileSync(join(root, "docs", "samples", `model-compare-${model.replace(/[^\w.-]+/g, "_")}-e${ensembleRunsFrom(env)}.json`), `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify(out, null, 2));
}
