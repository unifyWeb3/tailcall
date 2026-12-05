// Scripted OpenAI-compatible endpoint for tests. Routes by the system prompt's role line.
import type { LlmFetch } from "../src/index.js";

export type Role = "planner" | "analyst" | "skeptic";
export interface Seen {
  role: Role;
  system: string;
  user: string;
  body: Record<string, unknown>;
}
export type Reply = unknown | { httpStatus: number; text: string };

export function roleOf(system: string): Role {
  if (system.includes("You choose which extra")) return "planner";
  if (system.includes("You are the analyst")) return "analyst";
  return "skeptic";
}

export function fakeLlm(handler: (role: Role, n: number, seen: Seen) => Reply): { fetch: LlmFetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const counts: Record<Role, number> = { planner: 0, analyst: 0, skeptic: 0 };
  const fetchFn: LlmFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { messages: { content: string }[] } & Record<string, unknown>;
    const system = body.messages[0]?.content ?? "";
    const user = body.messages[1]?.content ?? "";
    const role = roleOf(system);
    const s: Seen = { role, system, user, body };
    seen.push(s);
    const reply = handler(role, counts[role]++, s);
    if (reply !== null && typeof reply === "object" && "httpStatus" in reply) {
      const r = reply as { httpStatus: number; text: string };
      return new Response(r.text, { status: r.httpStatus });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return { fetch: fetchFn, seen };
}
