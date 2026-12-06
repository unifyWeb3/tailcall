// Model descriptors (D68). A descriptor names one model on our endpoint plus any fixed request
// options we send with it; `model_id_hash` (docs/HASHING.md, byte 56) is the SHA-256 of the
// descriptor's UTF-8 bytes. The options registry is code, not configuration, so it is
// pre-registered with the chain (docs/CLAIM_LEDGER_ADDENDUM_2026-12-05.md) and cannot change
// silently after the first sealed call. Never contains Coingecko data.
import { sha256Hex, utf8 } from "@tailcall/core";

/** Fixed extra request fields per model id. Keys are sorted when serialized. */
export const MODEL_OPTIONS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // A reasoning model: under json_schema it spends the token cap on reasoning and returns no
  // content. With thinking off it answers in about 2 s (2026-12-05 test, D68).
  "nvidia/nemotron-3.5-lightning-30b-a3b": { chat_template_kwargs: { enable_thinking: false } },
};

/**
 * Per-call timeout per model where it differs from the default (LLM_TIMEOUT_MS, 45 s). Registered
 * in docs/CLAIM_LEDGER_ADDENDUM_2026-12-06-model-chain-timeout.md. Not part of the descriptor:
 * it changes when we stop waiting, not what we send.
 */
export const MODEL_TIMEOUT_MS: Readonly<Record<string, number>> = {
  // Analyst p95 42.1 s on 2026-12-06 (D73): 45 s would cut its slowest answers.
  "minimaxai/minimax-m3.1-flash": 60_000,
};

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
};

/** "<model id>" or "<model id>#<canonical JSON of its options>". */
export function modelDescriptor(model: string): string {
  const opts = MODEL_OPTIONS[model];
  return opts ? `${model}#${canonical(opts)}` : model;
}

/** sha256 hex of the descriptor's UTF-8 bytes: the call's model_id_hash. */
export function modelIdHashHex(descriptor: string): string {
  return sha256Hex(utf8(descriptor));
}
