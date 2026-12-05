// One structured LLM step: prompt in, schema-valid object out, or a typed failure. A model that
// rejects strict json_schema (HTTP 400) gets one retry in json_object mode; nothing else retries,
// because each call takes tens of seconds and the pipeline degrades instead (section 7.8).
import type { z } from "zod";
import type { JsonMode, LlmCaller } from "./llm.js";
import { jsonSchemaOf } from "./llmSchemas.js";

export type StepResult<T> =
  | { readonly ok: true; readonly value: T; readonly latencyMs: number; readonly descriptor: string | null }
  | { readonly ok: false; readonly error: string; readonly latencyMs: number };

export async function runStep<T>(
  llm: LlmCaller,
  mode: JsonMode,
  purpose: string,
  prompt: { system: string; user: string },
  schema: z.ZodType<T>,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<StepResult<T>> {
  const js = jsonSchemaOf(schema);
  const once = async (m: JsonMode): Promise<StepResult<T> & { status: number | null }> => {
    const r = await llm.complete({ purpose, system: prompt.system, user: prompt.user, schemaName: purpose, schema: js, maxTokens, mode: m, ...(signal ? { signal } : {}) });
    if (r.error) return { ok: false, error: r.error, latencyMs: r.latencyMs, status: r.httpStatus };
    const parsed = schema.safeParse(r.json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `schema: ${issue ? `${issue.path.join("/")} ${issue.message}` : "invalid"}`, latencyMs: r.latencyMs, status: r.httpStatus };
    }
    return { ok: true, value: parsed.data, latencyMs: r.latencyMs, status: r.httpStatus, descriptor: r.descriptor };
  };
  const first = await once(mode);
  if (!first.ok && mode === "json_schema" && first.status === 400) {
    const second = await once("json_object");
    return { ...second, latencyMs: first.latencyMs + second.latencyMs };
  }
  return first;
}
