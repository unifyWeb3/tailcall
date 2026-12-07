// OpenAI-compatible chat client (LLM_BASE_URL, LLM_API_KEY, LLM_MODELS). Temperature 0, hard
// token caps, timeout and AbortSignal on every call. The key travels only in the Authorization
// header; errors and records never contain it.
//
// Fallback chain (D68): LLM_MODELS is an ordered, comma-separated list. A request goes to the first
// model whose circuit breaker admits it; on a timeout (45 s), a network failure, HTTP 429 or 5xx,
// or an answer without content it goes to the next. A session (one candidate) only moves forward
// along the chain, so its steps never bounce between models. Every result names the model that
// produced it. When every model fails the result is an error starting "all models failed".
import { ConfigError } from "@tailcall/core";
import { CircuitBreaker, type BreakerSnapshot, type Clock, type Env } from "@tailcall/data";
import { MODEL_OPTIONS, MODEL_TIMEOUT_MS, modelDescriptor } from "./models.js";

export type JsonMode = "json_schema" | "json_object" | "guided_json" | "prompt_only";

export interface LlmConfig {
  readonly baseUrl: string;
  /** The first model of the chain. */
  readonly model: string;
  /** The rest of the chain, in order. */
  readonly fallbacks?: readonly string[];
  readonly timeoutMs: number;
}

/** Per-call timeout (D68). */
export const LLM_TIMEOUT_MS = 45_000;
/** Consecutive failures that open a model's breaker, and how long it stays open (D68). */
export const LLM_BREAKER_THRESHOLD = 3;
export const LLM_BREAKER_COOLDOWN_MS = 10 * 60_000;
/** Health probe timeout per fallback model at the start of a --once tick (D69). */
export const LLM_HEALTH_TIMEOUT_MS = 8_000;
/**
 * The primary model's probe: 20 s per attempt and one retry (D79). Its 8 s probe timed out on
 * minimax while the model still answered calls within its 60 s call timeout (rehearsal 2026-12-06).
 */
export const LLM_PRIMARY_HEALTH_TIMEOUT_MS = 20_000;
export const LLM_PRIMARY_HEALTH_ATTEMPTS = 2;

/** Probe timeout and attempts for the model at `index` in the chain. */
export function healthProbePlan(index: number): { readonly timeoutMs: number; readonly attempts: number } {
  return index === 0 ? { timeoutMs: LLM_PRIMARY_HEALTH_TIMEOUT_MS, attempts: LLM_PRIMARY_HEALTH_ATTEMPTS } : { timeoutMs: LLM_HEALTH_TIMEOUT_MS, attempts: 1 };
}

/** One model's breaker as persisted between --once ticks (D69). Model ids and counts only. */
export interface BreakerRecord extends BreakerSnapshot {
  readonly model: string;
}

export interface HealthResult {
  readonly model: string;
  /** "ok", "failed" (breaker opened), or "skipped" (breaker open, cooldown not over). */
  readonly status: "ok" | "failed" | "skipped";
  /** Latency of the last attempt (the one that answered, when status is ok). */
  readonly latencyMs: number;
  /** Requests sent: up to 2 for the primary, 1 for a fallback; 0 when skipped. */
  readonly attempts: number;
  readonly error: string | null;
}

const MODEL_ID = /^[\w.\-/:]+$/;

export function parseLlmConfig(env: Env): { config: LlmConfig; apiKey: string } {
  const raw = env["LLM_BASE_URL"] ?? "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("LLM_BASE_URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new ConfigError("LLM_BASE_URL must use https");
  // LLM_MODELS wins; LLM_MODEL alone is a one-model chain. Both set and different: refuse, so a
  // stale line cannot silently pick the model.
  const list = env["LLM_MODELS"];
  const single = env["LLM_MODEL"];
  const models = list !== undefined && list !== "" ? list.split(",").map((m) => m.trim()) : [single ?? ""];
  if (models.some((m) => !MODEL_ID.test(m))) throw new ConfigError("LLM_MODELS (or LLM_MODEL) is missing or has a malformed model id");
  if (new Set(models).size !== models.length) throw new ConfigError("LLM_MODELS lists a model twice");
  if (list && single && single !== models[0]) throw new ConfigError("LLM_MODEL and LLM_MODELS disagree; keep only LLM_MODELS");
  const apiKey = env["LLM_API_KEY"] ?? "";
  if (apiKey.length < 8) throw new ConfigError("LLM_API_KEY is missing");
  const [model, ...fallbacks] = models as [string, ...string[]];
  return { config: { baseUrl: url.toString().replace(/\/+$/, ""), model, fallbacks, timeoutMs: LLM_TIMEOUT_MS }, apiKey };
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
  /** Overrides the configured timeout for this request (health probe, D69). */
  readonly timeoutMs?: number;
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
  /** Descriptor of the model that produced this result (models.ts); null when none answered. */
  readonly descriptor: string | null;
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

  readonly #breakers = new Map<string, CircuitBreaker>();

  /** The chain, in order. */
  get models(): readonly string[] {
    return [this.config.model, ...(this.config.fallbacks ?? [])];
  }

  toJSON(): Record<string, unknown> {
    return { models: this.models };
  }

  breaker(model: string): CircuitBreaker {
    let b = this.#breakers.get(model);
    if (!b) {
      b = new CircuitBreaker(this.clock, LLM_BREAKER_THRESHOLD, LLM_BREAKER_COOLDOWN_MS);
      this.#breakers.set(model, b);
    }
    return b;
  }

  /** Per-call timeout for a model: its registered value (MODEL_TIMEOUT_MS) or the configured default. */
  timeoutFor(model: string): number {
    return MODEL_TIMEOUT_MS[model] ?? this.config.timeoutMs;
  }

  /** Every chain model's breaker, for persisting between --once ticks. */
  breakerRecords(): BreakerRecord[] {
    return this.models.map((model) => ({ model, ...this.breaker(model).snapshot() }));
  }

  /** Restores persisted breakers; records for models not in the chain are ignored. */
  restoreBreakers(records: readonly BreakerRecord[]): void {
    for (const r of records) if (this.models.includes(r.model)) this.breaker(r.model).restore(r);
  }

  /**
   * One tiny request per model with an 8 s timeout (D69). A model whose breaker is open and still
   * cooling down is skipped without a request; a half-open one gets this as its probe. Any failure
   * opens the breaker at once, so the tick's candidates skip that model without waiting.
   */
  async healthProbe(signal?: AbortSignal): Promise<HealthResult[]> {
    const out: HealthResult[] = [];
    for (const [index, model] of this.models.entries()) {
      const b = this.breaker(model);
      if (!b.tryAcquire()) {
        out.push({ model, status: "skipped", latencyMs: 0, attempts: 0, error: "circuit open" });
        continue;
      }
      const plan = healthProbePlan(index);
      let r: LlmResult | undefined;
      let attempts = 0;
      while (attempts < plan.attempts) {
        attempts++;
        r = await this.once(model, { purpose: "health", system: "Reply with the word OK.", user: "OK?", schemaName: "health", schema: {}, maxTokens: 16, mode: "prompt_only", timeoutMs: plan.timeoutMs, ...(signal ? { signal } : {}) });
        // An HTTP 200 means the model is serving, even if a short cap left no content.
        if (r.httpStatus === 200 || r.error === "aborted") break;
      }
      if (!r) continue;
      if (r.httpStatus === 200) {
        b.onSuccess();
        out.push({ model, status: "ok", latencyMs: r.latencyMs, attempts, error: null });
      } else {
        // The breaker opens only when every attempt failed.
        if (r.error !== "aborted") b.trip();
        out.push({ model, status: "failed", latencyMs: r.latencyMs, attempts, error: r.error });
      }
    }
    return out;
  }

  /** A forward-only view of the chain for one candidate's steps. */
  session(): LlmSession {
    return new LlmSession(this);
  }

  /** One request, starting at the head of the chain. */
  complete(req: LlmRequest): Promise<LlmResult> {
    return this.session().complete(req);
  }

  /** Walks the chain from index `from`. Returns the result and the index that produced it. */
  async completeFrom(req: LlmRequest, from: number): Promise<{ result: LlmResult; index: number }> {
    const tried: string[] = [];
    let last: LlmResult | undefined;
    for (let i = from; i < this.models.length; i++) {
      const model = this.models[i] as string;
      const b = this.breaker(model);
      if (!b.tryAcquire()) {
        tried.push(`${model}: circuit open`);
        continue;
      }
      const r = await this.once(model, req);
      if (r.error === null) b.onSuccess();
      // Our own abort, or an error that is not about availability (HTTP 400: the step retries in
      // json_object mode on the same model): return it as is, breaker untouched.
      if (r.error === null || !shouldFallBack(r.error)) return { result: r, index: i };
      b.onFailure();
      tried.push(`${model}: ${r.error.slice(0, 60)}`);
      last = r;
    }
    const error = `all models failed (${tried.join("; ") || "empty chain"})`;
    return {
      result: last ? { ...last, error, json: undefined, descriptor: null } : { purpose: req.purpose, model: "", mode: req.mode, request: { system: req.system, user: req.user, maxTokens: req.maxTokens }, httpStatus: null, content: null, finishReason: null, promptTokens: null, completionTokens: null, latencyMs: 0, error, json: undefined, descriptor: null },
      index: this.models.length,
    };
  }

  /** One request to one model. */
  async once(model: string, req: LlmRequest): Promise<LlmResult> {
    const body: Record<string, unknown> = {
      ...(MODEL_OPTIONS[model] ?? {}),
      model,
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
    const timeout = AbortSignal.timeout(req.timeoutMs ?? this.timeoutFor(model));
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
      model,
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
    return { ...exchange, json: content === null ? undefined : extractJson(content), descriptor: error === null ? modelDescriptor(model) : null };
  }
}

/** Errors that move a request to the next model: transport, overload, or an empty answer. */
export function shouldFallBack(error: string): boolean {
  return error === "timeout" || error.startsWith("network") || /^HTTP (429|5\d\d)\b/.test(error) || error === "response had no message content";
}

/** Forward-only position in the chain for one candidate (D68). */
export class LlmSession {
  #index = 0;
  constructor(readonly client: LlmClient) {}

  async complete(req: LlmRequest): Promise<LlmResult> {
    const { result, index } = await this.client.completeFrom(req, this.#index);
    if (index > this.#index && index < this.client.models.length) this.#index = index;
    return result;
  }
}

/** What a pipeline step needs: an LlmClient or one of its sessions. */
export interface LlmCaller {
  complete(req: LlmRequest): Promise<LlmResult>;
}
