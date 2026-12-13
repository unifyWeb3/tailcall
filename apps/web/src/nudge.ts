// Keeps the sealing worker alive when GitHub's cron is late (D90). GET /api/check?tick=1 asks GitHub
// when the tick workflow last ran and dispatches it only if that was more than STALE_MS ago and none
// is running. The guard is the limit: callers can cause at most one dispatch per STALE_MS, so the
// route needs no secret. The token (GITHUB_DISPATCH_TOKEN, Actions read and write on this one
// repository) is read from the server environment and never leaves it.
const REPO = "unifyWeb3/tailcall";
const WORKFLOW = "tick.yml";
export const STALE_MS = 14 * 60_000;
const MIN_GAP_MS = 60_000;

export type NudgeAction = "dispatched" | "fresh" | "busy" | "throttled" | "disabled" | "error";
export interface NudgeEnv {
  readonly GITHUB_DISPATCH_TOKEN?: string | undefined;
}

let lastLook = 0;

export async function nudgeTick(env: NudgeEnv, fetchFn: typeof fetch = fetch, nowMs: number = Date.now()): Promise<{ ok: boolean; action: NudgeAction }> {
  const token = env.GITHUB_DISPATCH_TOKEN;
  if (!token) return { ok: true, action: "disabled" };
  if (nowMs - lastLook < MIN_GAP_MS) return { ok: true, action: "throttled" };
  lastLook = nowMs;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "tailcall-tick-nudge",
  };
  const base = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}`;
  try {
    const runs = await fetchFn(`${base}/runs?per_page=1`, { headers });
    if (!runs.ok) return { ok: false, action: "error" };
    const body = (await runs.json()) as { workflow_runs?: { status?: string; created_at?: string }[] };
    const last = body.workflow_runs?.[0];
    if (last) {
      if (last.status === "in_progress" || last.status === "queued" || last.status === "waiting") return { ok: true, action: "busy" };
      const at = Date.parse(last.created_at ?? "");
      if (Number.isFinite(at) && nowMs - at < STALE_MS) return { ok: true, action: "fresh" };
    }
    const d = await fetchFn(`${base}/dispatches`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ref: "main" }) });
    return d.status === 204 ? { ok: true, action: "dispatched" } : { ok: false, action: "error" };
  } catch {
    return { ok: false, action: "error" };
  }
}

/** For tests: forget the in-memory throttle. */
export function resetNudgeThrottle(): void {
  lastLook = 0;
}
