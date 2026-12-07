// Worker entry point.
//   worker --shadow --once     one tick, then exit (non-zero on an invariant breach)
//   worker --shadow --daemon   tick every WORKER_TICK_SECONDS; heartbeat every 10 s
//   worker --live --once       one live tick: reconcile, reveal/resolve, seal new calls (M4, D78)
//   worker --live --daemon     the same in a loop (reconcile every 30 s)
//   worker report              print the aggregates-only shadow report
// Without --shadow or --live the worker refuses to start. SIGTERM/SIGINT abort in-flight I/O and
// exit within 10 s.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "@tailcall/core";
import { createLogger, loadDataConfig, loadEnv, openDb, openRuntime, realClock, seededRng, writeFileAtomic } from "@tailcall/data";
import { calibrationKFrom, ensembleRunsFrom, LlmClient, parseLlmConfig, RULE_NAMES, type JsonMode } from "@tailcall/agent";
import { buildDataReport, dataReportMarkdown } from "./dataReport.js";
import { buildReport, buildSpreadLedger } from "./report.js";
import { DEFAULT_SCOUT } from "./scout.js";
import { runLive } from "./live/run.js";
import { ShadowDb } from "./shadowDb.js";
import { shadowTick, type TickConfig } from "./tick.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const args = new Set(process.argv.slice(2));
const env = loadEnv(root, process.env);

function intEnv(name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer in [${min}, ${max}]`);
  return n;
}

async function main(): Promise<number> {
  if (args.has("--live")) {
    const once = args.has("--once");
    if (once === args.has("--daemon")) {
      console.error("give exactly one of --once or --daemon");
      return 2;
    }
    return runLive({ root, env, once, rehearsal: args.has("--rehearsal"), intEnv });
  }
  // Probe mode (D67) keeps its own database, evidence cache, heartbeat and clock in data/probe/,
  // so it never mixes with the full-pipeline shadow.
  const probe = args.has("--probe");
  const base = loadDataConfig(root, env);
  const cfg = probe ? { ...base, dataDir: join(base.dataDir, "probe") } : base;
  const log = createLogger(cfg.secrets, undefined, env["LOG_LEVEL"] ?? "info");
  const rt = openRuntime(cfg, log);
  const sdb = new ShadowDb(rt.db);
  try {
    if (args.has("report")) {
      const report = buildReport(rt.db, realClock.nowMs(), probe ? "probe" : "shadow");
      writeFileAtomic(join(cfg.dataDir, probe ? "probe-report.json" : "shadow-report.json"), new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`));
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    if (args.has("data-report")) {
      // Aggregates only (D71): both shadows, written under data/reports/ (not committed).
      const probePath = join(base.dataDir, "probe", "tailcall.db");
      const probeDb = existsSync(probePath) ? openDb(probePath) : null;
      try {
        const r = buildDataReport({ shadow: rt.db, probe: probeDb }, realClock.nowMs());
        const dir = join(base.dataDir, "reports");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const stamp = r.generated_at.slice(0, 16).replace(/[:]/g, "");
        const md = dataReportMarkdown(r);
        writeFileAtomic(join(dir, `data-report-${stamp}Z.json`), new TextEncoder().encode(`${JSON.stringify(r, null, 2)}\n`));
        writeFileAtomic(join(dir, `data-report-${stamp}Z.md`), new TextEncoder().encode(md));
        console.log(md);
      } finally {
        probeDb?.close();
      }
      return 0;
    }
    if (args.has("clock-start")) {
      // Starts the shadow clock now (D62). Refuses while a worker is beating.
      const r = sdb.startClock(realClock.nowMs());
      if (!r.ok) {
        console.error(`clock-start refused: ${r.reason}`);
        return 2;
      }
      console.log(JSON.stringify({ clock_start: new Date(realClock.nowMs()).toISOString(), previous: r.previous === null ? null : new Date(r.previous).toISOString() }));
      return 0;
    }
    if (!args.has("--shadow")) {
      console.error("run with --shadow (no chain writes) or --live");
      return 2;
    }
    const once = args.has("--once");
    if (once === args.has("--daemon")) {
      console.error("give exactly one of --once or --daemon");
      return 2;
    }
    if (cfg.provider !== "key") {
      console.error("shadow mode needs CG_PROVIDER=key (liquidity_events is Analyst-only)");
      return 2;
    }

    let llm: LlmClient | null = null;
    if (!probe) try {
      const { config, apiKey } = parseLlmConfig(env);
      llm = new LlmClient(config, apiKey, (u, i) => fetch(u, i), realClock, (x) => sdb.logLlm(realClock.nowMs(), x));
    } catch (e) {
      log.warn({ err: e instanceof Error ? e.message : "error" }, "LLM not configured: evidence-only cards, no calls");
    }

    const tickCfg: TickConfig = {
      maxCandidates: intEnv("SHADOW_MAX_CANDIDATES", 3, 0, 20),
      cycleCredits: intEnv("WORKER_CYCLE_CREDITS", 200, 10, 2000),
      resolveLimit: 50,
      rules: RULE_NAMES,
      scout: DEFAULT_SCOUT,
      llmMode: (env["LLM_JSON_MODE"] ?? "json_schema") as JsonMode,
      analystRuns: ensembleRunsFrom(env),
      // D70: off unless CALIBRATION_K is set; a malformed value refuses to start.
      calibrationKE4: calibrationKFrom(env),
      probe,
    };
    if (!["json_schema", "json_object", "prompt_only"].includes(tickCfg.llmMode)) throw new ConfigError("LLM_JSON_MODE must be json_schema, json_object or prompt_only");
    const tickSecs = intEnv("WORKER_TICK_SECONDS", 300, 30, 3600);

    const stop = new AbortController();
    let stopping = false;
    const onSignal = (sig: string): void => {
      if (stopping) return;
      stopping = true;
      log.info({ sig }, "stopping: aborting in-flight work");
      stop.abort(new Error("shutdown"));
      setTimeout(() => process.exit(0), 10_000).unref();
    };
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));

    const writeSpreadLedger = (): void =>
      writeFileAtomic(join(root, "ledger", "shadow-spread.json"), new TextEncoder().encode(`${JSON.stringify(buildSpreadLedger(rt.db, realClock.nowMs()), null, 2)}\n`));
    // --once (D69): breakers persist between processes in TICK_STATE_DIR (default data/tick-state;
    // the M4 workflow points it at its checkout of the tick-state branch). The daemon is unchanged.
    const stateDir = env["TICK_STATE_DIR"] ?? join(cfg.dataDir, "tick-state");
    if (once) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const deps = {
      rt,
      sdb,
      llm,
      clock: realClock,
      log,
      mode: once ? ("once" as const) : ("daemon" as const),
      seeded: seededRng,
      probe,
      ...(once ? { onceGuards: { breakerFile: join(stateDir, "llm-breakers.json") } } : {}),
    };
    if (once) {
      const s = await shadowTick(deps, tickCfg, stop.signal);
      if (!probe) writeSpreadLedger();
      console.log(JSON.stringify(s));
      writeFileSync(join(cfg.dataDir, "last-tick.json"), `${JSON.stringify(s)}\n`, { mode: 0o600 });
      return 0;
    }

    const beat = setInterval(() => sdb.touchHeartbeat(realClock.nowMs()), 10_000);
    try {
      while (!stop.signal.aborted) {
        const started = realClock.nowMs();
        try {
          const s = await shadowTick(deps, tickCfg, stop.signal);
          if (!probe) writeSpreadLedger();
          log.info(s, "tick done");
        } catch (e) {
          if (stop.signal.aborted) break;
          // An invariant breach (illegal transition, DB error) stops the daemon loudly.
          log.error({ err: e instanceof Error ? `${e.name}: ${e.message}` : "error" }, "tick failed");
          return 1;
        }
        const wait = Math.max(5_000, tickSecs * 1000 - (realClock.nowMs() - started));
        await realClock.sleep(wait, stop.signal).catch(() => undefined);
      }
    } finally {
      clearInterval(beat);
    }
    return 0;
  } finally {
    rt.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    // Error text only, never an object dump: config errors carry no secret values.
    // An InvariantError (live mode) exits 1 like any other failure; ConfigError exits 2.
    console.error(e instanceof Error ? `${e.name}: ${e.message}` : "worker failed");
    process.exit(e instanceof ConfigError ? 2 : 1);
  },
);
