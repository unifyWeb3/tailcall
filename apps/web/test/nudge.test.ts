// The tick nudge dispatches the sealing worker only when its last run is stale and none is running.
import { beforeEach, describe, expect, it } from "vitest";
import { nudgeTick, resetNudgeThrottle, STALE_MS } from "../src/nudge.js";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const env = { GITHUB_DISPATCH_TOKEN: "test-token" };

function gh(last: { status: string; created_at: string } | null, dispatchStatus = 204) {
  const calls: { url: string; method: string; auth: string | null }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, auth: new Headers(init?.headers).get("authorization") });
    if (method === "POST") return new Response(null, { status: dispatchStatus });
    return new Response(JSON.stringify({ workflow_runs: last ? [last] : [] }), { status: 200 });
  }) as typeof fetch;
  return { fn, calls };
}
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

describe("nudgeTick", () => {
  beforeEach(resetNudgeThrottle);

  it("does nothing without a token", async () => {
    const g = gh(null);
    expect(await nudgeTick({}, g.fn, NOW)).toEqual({ ok: true, action: "disabled" });
    expect(g.calls).toHaveLength(0);
  });

  it("dispatches main when the last run is older than the window", async () => {
    const g = gh({ status: "completed", created_at: ago(STALE_MS + 60_000) });
    expect(await nudgeTick(env, g.fn, NOW)).toEqual({ ok: true, action: "dispatched" });
    const post = g.calls.find((c) => c.method === "POST");
    expect(post?.url).toContain("/actions/workflows/tick.yml/dispatches");
    expect(post?.auth).toBe("Bearer test-token");
  });

  it("dispatches when the workflow has never run", async () => {
    expect((await nudgeTick(env, gh(null).fn, NOW)).action).toBe("dispatched");
  });

  it("does not dispatch when the last run is fresh or still running", async () => {
    const fresh = gh({ status: "completed", created_at: ago(5 * 60_000) });
    expect((await nudgeTick(env, fresh.fn, NOW)).action).toBe("fresh");
    expect(fresh.calls.every((c) => c.method === "GET")).toBe(true);
    resetNudgeThrottle();
    const busy = gh({ status: "in_progress", created_at: ago(60 * 60_000) });
    expect((await nudgeTick(env, busy.fn, NOW)).action).toBe("busy");
    expect(busy.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("looks at GitHub at most once a minute per instance", async () => {
    const g = gh({ status: "completed", created_at: ago(5 * 60_000) });
    await nudgeTick(env, g.fn, NOW);
    expect((await nudgeTick(env, g.fn, NOW + 10_000)).action).toBe("throttled");
    expect(g.calls).toHaveLength(1);
  });

  it("reports an error, never a token, when GitHub refuses", async () => {
    const r = await nudgeTick(env, gh({ status: "completed", created_at: ago(STALE_MS + 1) }, 403).fn, NOW);
    expect(r).toEqual({ ok: false, action: "error" });
    expect(JSON.stringify(r)).not.toContain("test-token");
  });
});
