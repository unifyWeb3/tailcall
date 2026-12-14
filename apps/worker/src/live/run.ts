// worker --live --once | --daemon (M4, D78). Boot: cluster and program checks, keys, the agent
// account, then the reconciler. A tick: reconcile → reveal/resolve/drain → scout and admit new calls
// → drain. The daemon reconciles every 30 s, drains every 5 s and ticks every WORKER_TICK_SECONDS.
//
// Refuses to start, loudly, when: SOLANA_RPC_URL is unset; a non-local RPC is not devnet (genesis
// hash); the program is still upgradeable on a non-local cluster (D77: revoked before the first
// sealed call); the synthetic source is asked for off a local validator; CALIBRATION_K is set
// (B1 for live calls is not yet computed from the ledger).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { KitChain, PROGRAM_ID, programDataAddressOf, readAgentState, readChaos, readLedgerRecords, resultsFor, upgradeAuthorityOf, type ChainPort } from "@tailcall/chain";
import { chooseT0, ConfigError, EVALUATION_CUTOFF_TS, RULE_SPECS, RULES, sha256, utf8 } from "@tailcall/core";
import { createLogger, loadDataConfig, openRuntime, realClock, refreshKeyStatus, seededRng, type Env } from "@tailcall/data";
import { calibrationKFrom, ensembleRunsFrom, LlmClient, parseLlmConfig, RULE_NAMES, type CallDecision, type JsonMode } from "@tailcall/agent";
import type { Logger } from "pino";
import { attemptResolution } from "../resolver.js";
import { DEFAULT_SCOUT } from "../scout.js";
import { ShadowDb } from "../shadowDb.js";
import { shadowTick, type TickConfig } from "../tick.js";
import { InvariantError, LiveEngine, syntheticPool } from "./engine.js";
import { failpointFrom } from "./failpoint.js";
import { acquireLock, LiveStore } from "./store.js";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** The demonstration agent (smoke-agent.json, D76 f) and the production agent (agent.json). Public keys only. */
export const DEMO_AGENT = "5wzEzpDFarqpnxT1mUGh6aapPJumzUJ2dJNQJQ4aC18w";
export const PRODUCTION_AGENT = "EgMTkUVsPFc8H73Hhxiu3JGBoK1xdExNv1jzKu8gMACD";

/**
 * --rehearsal (D82): real calls on devnet with the demo agent while the program is still
 * upgradeable. Refused for any other key, above all the production agent, and off devnet.
 */
export function rehearsalRefusal(agent: string, url: string): string | null {
  if (agent === PRODUCTION_AGENT) return "--rehearsal refuses the production agent key; the production worker stays blocked until the upgrade authority is revoked (D77)";
  if (agent !== DEMO_AGENT) return `--rehearsal runs only with the demo agent key (${DEMO_AGENT})`;
  if (isLocalRpc(url)) return "--rehearsal runs on devnet only";
  return null;
}
/** sha256 of the constant-5000 model descriptor (probe and synthetic calls; D67). */
const CONSTANT_MODEL_HASH = "cf48f292b9014fdbe9ad0931ecbc7725b6023091e1af52e24aeba3c2803de2aa";
const RECONCILE_EVERY_MS = 30_000;
const DRAIN_EVERY_MS = 5_000;

export function isLocalRpc(url: string): boolean {
  const h = new URL(url).hostname;
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/** A signer from `<NAME>_SECRET_KEY` (64-byte JSON array, the Actions secret) or `<NAME>_KEYPAIR_PATH`. Never logged. */
export async function loadSigner(env: Env, name: "AGENT" | "RESOLVER"): Promise<KeyPairSigner> {
  const inline = env[`${name}_SECRET_KEY`];
  const path = env[`${name}_KEYPAIR_PATH`];
  if (inline && path) throw new ConfigError(`set only one of ${name}_SECRET_KEY and ${name}_KEYPAIR_PATH`);
  const raw = inline ?? (path ? readFileSync(path, "utf8") : undefined);
  if (raw === undefined) throw new ConfigError(`${name}_SECRET_KEY or ${name}_KEYPAIR_PATH is required for --live`);
  let bytes: unknown;
  try {
    bytes = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${name} key is not a JSON byte array`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) throw new ConfigError(`${name} key must be 64 bytes`);
  return createKeyPairSignerFromBytes(new Uint8Array(bytes as number[]));
}

export async function checkCluster(chain: ChainPort, url: string, log: Logger, signal: AbortSignal, rehearsal = false): Promise<void> {
  const local = isLocalRpc(url);
  const genesis = await chain.genesisHash(signal);
  if (rehearsal && (local || genesis !== DEVNET_GENESIS)) throw new ConfigError("--rehearsal runs on devnet only (genesis check)");
  if (!local && genesis !== DEVNET_GENESIS) throw new ConfigError(`SOLANA_RPC_URL is not devnet (genesis ${genesis}); live mode runs on devnet or a local validator only`);
  const program = await chain.account(PROGRAM_ID, signal);
  if (!program) throw new ConfigError(`program ${PROGRAM_ID} is not deployed on this cluster`);
  const pd = await chain.account(programDataAddressOf(program), signal);
  if (!pd) throw new ConfigError("program data account not found");
  const { authority } = upgradeAuthorityOf(pd);
  log.info({ host: new URL(url).host, local, genesis, upgradeAuthority: authority ?? "none", rehearsal }, "cluster checked");
  if (authority !== null && rehearsal) {
    log.warn("rehearsal: the program is still upgradeable; demo-agent calls only, no claim uses them (D82)");
    return;
  }
  if (authority !== null && !local) {
    throw new ConfigError(`program ${PROGRAM_ID} is still upgradeable (authority ${authority}); revoke it with --final before sealing (D77)`);
  }
}

export interface LiveOptions {
  readonly root: string;
  readonly env: Env;
  readonly once: boolean;
  /** --rehearsal (D82): demo agent on devnet only. */
  readonly rehearsal?: boolean;
  readonly intEnv: (name: string, def: number, min: number, max: number) => number;
}

export async function runLive(o: LiveOptions): Promise<number> {
  const { env } = o;
  const url = env["SOLANA_RPC_URL"];
  if (!url) throw new ConfigError("SOLANA_RPC_URL is required for --live (no default: the cluster must be named)");
  const source = env["LIVE_SOURCE"] ?? "pipeline";
  if (source !== "pipeline" && source !== "synthetic") throw new ConfigError("LIVE_SOURCE must be pipeline or synthetic");
  if (source === "synthetic" && !isLocalRpc(url)) throw new ConfigError("LIVE_SOURCE=synthetic runs on a local validator only");
  // D81: CALIBRATION_K is supported (default 1.0, off); a value outside [0, 1] refuses to start.
  const calibrationKE4 = calibrationKFrom(env);
  const failpoint = failpointFrom(env["FAILPOINT"]);
  const rehearsal = o.rehearsal === true;
  if (rehearsal && source !== "pipeline") throw new ConfigError("--rehearsal runs the real pipeline only");
  const base = loadDataConfig(o.root, env);
  // The rehearsal keeps its own scratch and state (data/rehearsal/, under pnpm purge).
  const liveDir = env["LIVE_DATA_DIR"] ?? join(base.dataDir, rehearsal ? "rehearsal" : "live");
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const stateDir = env["TICK_STATE_DIR"] ?? join(liveDir, "tick-state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const cfg = { ...base, dataDir: liveDir };
  const agent = await loadSigner(env, "AGENT");
  const resolver = await loadSigner(env, "RESOLVER");
  if (rehearsal) {
    const why = rehearsalRefusal(agent.address, url);
    if (why) throw new ConfigError(why);
  }
  const secrets = [...cfg.secrets, env["RESOLVER_SECRET_KEY"]].filter((s): s is string => typeof s === "string" && s.length >= 8);
  const log = createLogger(secrets, undefined, env["LOG_LEVEL"] ?? "info");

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

  const release = acquireLock(join(liveDir, "live.lock"));
  const rt = source === "pipeline" ? openRuntime(cfg, log) : null;
  try {
    const chain = new KitChain(url);
    await checkCluster(chain, url, log, stop.signal, rehearsal);
    if (rt && cfg.provider !== "key") throw new ConfigError("live mode needs CG_PROVIDER=key");
    const sdb = rt ? new ShadowDb(rt.db) : null;
    const engine = await LiveEngine.create({
      chain,
      store: new LiveStore(join(stateDir, "live"), cfg.subKeys),
      agent,
      resolver,
      saltKey: cfg.subKeys.salt,
      clock: realClock,
      log,
      failpoint,
      resolve: async (t, signal) => {
        if (!rt || !sdb) return { kind: "retry", failure: "API", why: "no data runtime" };
        const a = await attemptResolution({ client: rt.client, store: rt.store, sdb, nowMs: () => realClock.nowMs() }, t, signal);
        return a.kind === "resolved" ? { kind: "resolved", outcome: a.outcome === 1 } : a;
      },
      ledgerDir: join(stateDir, "ledger", "calls"),
    });
    await engine.ensureAgent(env["LIVE_AGENT_NAME"] ?? "tailcall", stop.signal);
    log.info({ agent: agent.address, agentPda: engine.agentPda, resolver: resolver.address, source, stateDir }, "live worker ready");

    let llm: LlmClient | null = null;
    if (rt && sdb) {
      const { config, apiKey } = parseLlmConfig(env);
      llm = new LlmClient(config, apiKey, (u, i) => fetch(u, i), realClock, (x) => sdb.logLlm(realClock.nowMs(), x));
    }
    const tickCfg: TickConfig = {
      maxCandidates: o.intEnv("SHADOW_MAX_CANDIDATES", 3, 0, 20),
      cycleCredits: o.intEnv("WORKER_CYCLE_CREDITS", 200, 10, 2000),
      // Sealed calls are resolved by the engine from their own records, not the scratch table.
      resolveLimit: 0,
      rules: RULE_NAMES,
      scout: DEFAULT_SCOUT,
      llmMode: (env["LLM_JSON_MODE"] ?? "json_schema") as JsonMode,
      analystRuns: ensembleRunsFrom(env),
      calibrationKE4,
    };
    if (!["json_schema", "json_object", "prompt_only"].includes(tickCfg.llmMode)) throw new ConfigError("LLM_JSON_MODE must be json_schema, json_object or prompt_only");
    const syntheticCalls = o.intEnv("SYNTHETIC_CALLS", 2, 1, 10);
    // D82: the rehearsal stops scouting once this many calls are sealed (caps the demo agent's spend).
    const rehearsalMaxCalls = o.intEnv("REHEARSAL_MAX_CALLS", 5, 1, 20);
    const label = env["CHAOS_LABEL"] ?? "default";

    const tick = async (): Promise<unknown> => {
      if (source === "synthetic") {
        // Chaos runs: N synthetic pools per state directory, one call each, constant p = 5000.
        let admitted = 0;
        for (let k = 0; k < syntheticCalls; k++) {
          const pool = syntheticPool(sha256(utf8(`tailcall/chaos/${label}/${k}`)));
          if (engine.everHad(pool)) continue;
          const t0 = Number(chooseT0(await chain.chainTime(stop.signal)));
          const ruleId = RULES.LP_HOLD_1H;
          await engine.admit({ pool, dex: null, ruleId, pBps: 5000, t0, horizonTs: t0 + RULE_SPECS[ruleId].horizonSecs, decidedAtMs: realClock.nowMs(), modelIdHash: CONSTANT_MODEL_HASH, gateBits: 0, claimIds: [], source: "synthetic" }, stop.signal);
          admitted++;
        }
        return { synthetic_admitted: admitted };
      }
      if (!rt || !sdb) throw new Error("unreachable");
      // B1 from the agent's resolved calls on chain, read once per tick (D81).
      const b1 = await engine.b1Table(stop.signal);
      const sealed = engine.all().filter((r) => r.state !== "REJECTED").length;
      const scout = !rehearsal || sealed < rehearsalMaxCalls;
      if (!scout) log.info({ sealed, max: rehearsalMaxCalls }, "rehearsal: call cap reached; reveal and resolve only");
      return shadowTick(
        {
          rt,
          sdb,
          llm,
          clock: realClock,
          log,
          mode: o.once ? "once" : "daemon",
          seeded: seededRng,
          ...(o.once ? { onceGuards: { breakerFile: join(stateDir, "llm-breakers.json") } } : {}),
          live: {
            hasOpen: (pool, ruleId) => engine.hasOpen(pool, ruleId),
            b1Bps: (ruleId) => b1[ruleId] ?? 5000,
            admit: async (pool: string, dex: string | null, call: CallDecision, grounding: { firstPass: boolean | null; final: boolean | null }, signal?: AbortSignal) => {
              await engine.admit({ pool, dex, ruleId: call.ruleId, pBps: call.pBps, t0: call.t0, horizonTs: call.horizonTs, decidedAtMs: call.decidedAtMs, modelIdHash: call.modelIdHash, gateBits: call.gates.passed, gatesRan: call.gates.ran, claimIds: call.claimIds, source: "pipeline", firstPassGrounded: grounding.firstPass, cardGrounded: grounding.final, model: call.model, rawPBps: call.rawPBps, b1Bps: call.b1Bps, calibrationKE4: call.calibrationKE4 }, signal);
            },
          },
        },
        scout ? tickCfg : { ...tickCfg, maxCandidates: 0 },
        stop.signal,
      );
    };

    // A scout-phase failure (a 429 reading B1, a CoinGecko outage) must not discard the
    // reveals/resolves already persisted this tick: log it and retry scout next tick.
    // Invariant breaches still stop the worker loudly (D78).
    const tickGuarded = async (): Promise<unknown> => {
      try {
        return await tick();
      } catch (e) {
        if (e instanceof InvariantError || stop.signal.aborted) throw e;
        log.error({ err: e instanceof Error ? e.message : String(e) }, "scout tick failed; retry next tick");
        return { scout_failed: e instanceof Error ? e.name : "error" };
      }
    };

    // results.json and results.sha256 next to the call records (M5; D83): recomputed from chain
    // state after every tick, so `pnpm verify` can check them. A failure here is logged; it never
    // blocks the state commit.
    const ledgerRoot = join(stateDir, "ledger");
    const writeResults = async (): Promise<void> => {
      try {
        const st = await readAgentState(chain, agent.address, stop.signal);
        const r = resultsFor(st, readLedgerRecords(ledgerRoot), readChaos(ledgerRoot), Math.min(st.chainTime, EVALUATION_CUTOFF_TS));
        mkdirSync(ledgerRoot, { recursive: true });
        writeFileSync(join(ledgerRoot, "results.json"), r.json);
        writeFileSync(join(ledgerRoot, "results.sha256"), `${r.sha256}  results.json\n`);
        log.info({ sha256: r.sha256 }, "results written");
      } catch (e) {
        log.error({ err: e instanceof Error ? e.message : String(e) }, "results not written");
      }
    };

    if (o.once) {
      await engine.reconcile(stop.signal);
      // A fresh runner has no /key reading, so the headroom guard would refuse every resolve in
      // the first advance (and in both if the scout phase fails before it reads /key). Read it first.
      if (rt && rt.credits.keyStatusStale()) {
        try {
          await refreshKeyStatus(rt, stop.signal);
        } catch (e) {
          log.warn({ err: e instanceof Error ? e.name : "error" }, "key status refresh failed; resolves wait for the scout phase");
        }
      }
      await engine.advance(stop.signal);
      const t = await tickGuarded();
      await engine.advance(stop.signal);
      await writeResults();
      const states: Record<string, number> = {};
      for (const r of engine.all()) states[r.state] = (states[r.state] ?? 0) + 1;
      const summary = { tick: t, engine: engine.stats, records: states, open: engine.open().map((r) => ({ state: r.state, rule: r.ruleId, horizon_ts: r.horizonTs })) };
      console.log(JSON.stringify(summary));
      writeFileSync(join(liveDir, "last-tick.json"), `${JSON.stringify(summary)}\n`, { mode: 0o600 });
      return 0;
    }

    const beat = sdb ? setInterval(() => sdb.touchHeartbeat(realClock.nowMs()), 10_000) : null;
    const tickSecs = o.intEnv("WORKER_TICK_SECONDS", 300, 30, 3600);
    try {
      await engine.reconcile(stop.signal);
      let nextTick = 0;
      let nextReconcile = realClock.nowMs() + RECONCILE_EVERY_MS;
      while (!stop.signal.aborted) {
        const now = realClock.nowMs();
        if (now >= nextReconcile) {
          await engine.reconcile(stop.signal);
          nextReconcile = now + RECONCILE_EVERY_MS;
        }
        await engine.advance(stop.signal);
        if (realClock.nowMs() >= nextTick) {
          const t = await tickGuarded();
          log.info({ tick: t, engine: engine.stats }, "live tick done");
          await writeResults();
          nextTick = realClock.nowMs() + tickSecs * 1000;
        }
        await realClock.sleep(DRAIN_EVERY_MS, stop.signal).catch(() => undefined);
      }
    } finally {
      if (beat) clearInterval(beat);
    }
    return 0;
  } catch (e) {
    if (stop.signal.aborted && !(e instanceof Error && e.name === "InvariantError")) return 0;
    throw e;
  } finally {
    rt?.close();
    release();
  }
}
