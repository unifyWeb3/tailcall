// Structured-output smoke test against the configured model. Tries each JSON mode once with a
// small schema and reports which modes return schema-valid JSON. Never prints the key.
// Run: pnpm llm:smoke
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { LlmClient, parseLlmConfig, type JsonMode } from "../index.js";
import { loadEnv, realClock } from "@tailcall/data";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const { config, apiKey } = parseLlmConfig(loadEnv(root, process.env));
const client = new LlmClient(config, apiKey, (u, i) => fetch(u, i), realClock);

const Answer = z.object({ verdict: z.enum(["ok", "fail"]), count: z.number().int().min(0).max(10), words: z.array(z.string().max(20)).max(3) }).strict();
const schema = z.toJSONSchema(Answer) as Record<string, unknown>;
const modes: JsonMode[] = ["json_schema", "guided_json", "json_object", "prompt_only"];
const results = [];
for (const mode of modes) {
  const r = await client.complete({
    purpose: "smoke",
    system: "You return only a JSON object that matches the given schema. No prose.",
    user: `Schema: ${JSON.stringify(schema)}\nReturn verdict "ok", count 3, and words ["alpha","beta","gamma"].`,
    schemaName: "smoke",
    schema,
    maxTokens: 512,
    mode,
  });
  const parsed = Answer.safeParse(r.json);
  results.push({
    mode,
    http_status: r.httpStatus,
    error: r.error,
    finish_reason: r.finishReason,
    latency_ms: r.latencyMs,
    prompt_tokens: r.promptTokens,
    completion_tokens: r.completionTokens,
    json_found: r.json !== undefined,
    schema_valid: parsed.success,
    exact_answer: parsed.success && parsed.data.verdict === "ok" && parsed.data.count === 3 && parsed.data.words.join() === "alpha,beta,gamma",
    content_has_think_block: (r.content ?? "").includes("<think>"),
    content_chars: r.content?.length ?? 0,
  });
}
console.log(JSON.stringify({ at: new Date().toISOString(), model: config.model, endpoint_host: new URL(config.baseUrl).host, results }, null, 2));
