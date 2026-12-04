// pnpm probe: reads /key once (1 credit) and prints the plan and credits. Never prints the key.
// The call is logged (endpoint, status, credits, time) and its body stored encrypted.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createLogger, loadDataConfig, loadEnv, openRuntime, refreshKeyStatus } from "../index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const cfg = loadDataConfig(root, loadEnv(root, process.env));
const log = createLogger(cfg.secrets, undefined, "warn");
if (cfg.provider !== "key") {
  console.error(`probe needs CG_PROVIDER=key (got ${cfg.provider})`);
  process.exit(2);
}
const rt = openRuntime(cfg, log);
try {
  const { status: s, fetchId, httpStatus, fetchedAtMs } = await refreshKeyStatus(rt, AbortSignal.timeout(45_000));
  const headroom = rt.credits.headroom();
  const out = {
    call: { endpoint: "/key", http_status: httpStatus, credits_charged: rt.provider.creditCost, fetched_at: new Date(fetchedAtMs).toISOString(), fetch_id: fetchId },
    plan: s.plan,
    plan_rpm: s.rpm,
    our_rpm_budget: cfg.rpmBudget,
    monthly_credit: s.monthlyCredit,
    used_this_month: s.used,
    remaining_this_month: s.remaining,
    headroom_pct: headroom === undefined ? null : Number((headroom * 100).toFixed(2)),
    abstain_below_pct: 20,
    credits_logged_today: rt.credits.creditsToday(),
  };
  console.log(JSON.stringify(out, null, 2));
} finally {
  rt.close();
}
