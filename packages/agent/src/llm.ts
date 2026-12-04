// OpenAI-compatible chat client (LLM_BASE_URL, LLM_API_KEY, LLM_MODEL). Temperature 0, hard
// token caps, timeout and AbortSignal on every call. The key travels only in the Authorization
// header; errors and records never contain it.
import { ConfigError } from "@tailcall/core";
import type { Clock, Env } from "@tailcall/data";

export type JsonMode = "json_schema" | "json_object" | "guided_json" | "prompt_only";

export interface LlmConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly timeoutMs: number;
}

export function parseLlmConfig(env: Env): { config: LlmConfig; apiKey: string } {
  const raw = env["LLM_BASE_URL"] ?? "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("LLM_BASE_URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new ConfigError("LLM_BASE_URL must use https");
  const model = env["LLM_MODEL"] ?? "";
  if (!/^[\w.\-/:]+$/.test(model)) throw new ConfigError("LLM_MODEL is missing or malformed");
  const apiKey = env["LLM_API_KEY"] ?? "";
  if (apiKey.length < 8) throw new ConfigError("LLM_API_KEY is missing");
  return { config: { baseUrl: url.toString().replace(/\/+$/, ""), model, timeoutMs: 90_000 }, apiKey };
}

export interface LlmRequest {
  readonly purpose: string;
  readonly system: string;
  readonly user: string;
  readonly schemaName: string;
  /** JSON Schema of the expected object. */
  readonly schema: Record<string, unknown>;
  readonly maxTokens: number;
  readonly mode: JsonMode;
  readonly signal?: AbortSignal;
}

export interface LlmExchange {
  readonly purpose: string;
  readonly model: string;
  readonly mode: JsonMode;
  readonly request: { readonly system: string; readonly user: string; readonly maxTokens: number };
  readonly httpStatus: number | null;
  readonly content: string | null;
  readonly finishReason: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
}

export interface LlmResult extends LlmExchange {
  /** Parsed JSON object, or undefined when the content held none. */
  readonly json: unknown;
}

export class LlmError extends Error {
  override name = "LlmError";
}

export type LlmFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;

/** Strips reasoning blocks and code fences, then parses the first top-level JSON object. */
export function extractJson(content: string): unknown {
  const noThink = content.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "");
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(noThink);
  const text = (fenced?.[1] ?? noThink).trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export class LlmClient {
  readonly #apiKey: string;

  constructor(
    readonly config: LlmConfig,
    apiKey: string,
    private readonly fetchFn: LlmFetch,
    private readonly clock: Clock,
    private readonly record: (x: LlmExchange) => void = () => {},
  ) {
    this.#apiKey = apiKey;
  }

  toJSON(): Record<string, string> {
    return { model: this.config.model };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const body: Record<string, unknown> = {
      model: this.config.model,
      temperature: 0,
      top_p: 1,
      max_tokens: req.maxTokens,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
    };
    if (req.mode === "json_schema") body["response_format"] = { type: "json_schema", json_schema: { name: req.schemaName, schema: req.schema, strict: true } };
    if (req.mode === "json_object") body["response_format"] = { type: "json_object" };
    if (req.mode === "guided_json") body["nvext"] = { guided_json: req.schema };

    const started = this.clock.nowMs();
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
    let httpStatus: number | null = null;
    let content: string | null = null;
    let finishReason: string | null = null;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let error: string | null = null;
    try {
      const res = await this.fetchFn(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${this.#apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      httpStatus = res.status;
      const text = await res.text();
      if (res.status !== 200) {
        error = `HTTP ${res.status}: ${text.slice(0, 300).replaceAll(this.#apiKey, "***")}`;
      } else {
        const j = JSON.parse(text) as {
          choices?: { message?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const choice = j.choices?.[0];
        content = choice?.message?.content ?? null;
        finishReason = choice?.finish_reason ?? null;
        promptTokens = j.usage?.prompt_tokens ?? null;
        completionTokens = j.usage?.completion_tokens ?? null;
        if (content === null) error = "response had no message content";
      }
    } catch {
      error = timeout.aborted ? "timeout" : req.signal?.aborted ? "aborted" : "network or parse failure";
    }
    const exchange: LlmExchange = {
      purpose: req.purpose,
      model: this.config.model,
      mode: req.mode,
      request: { system: req.system, user: req.user, maxTokens: req.maxTokens },
      httpStatus,
      content,
      finishReason,
      promptTokens,
      completionTokens,
      latencyMs: this.clock.nowMs() - started,
      error,
    };
    this.record(exchange);
    return { ...exchange, json: content === null ? undefined : extractJson(content) };
  }
}
