// Runtime configuration. Strict parsing: a typo fails loudly instead of selecting a default
// that looks right. Secret values are held here and never logged or put in error messages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertKeyFingerprint, ConfigError, deriveSubKeys, parseLedgerKey, publishEvidenceHashes, type SubKeys } from "@tailcall/core";

export type Env = Readonly<Record<string, string | undefined>>;
export type ProviderChoice = "key" | "keyless" | "replay";

export interface DataConfig {
  readonly provider: ProviderChoice;
  /** Present only when provider is "key". */
  readonly coingeckoApiKey: string | undefined;
  readonly rpmBudget: number;
  readonly ledgerKey: Uint8Array;
  readonly subKeys: SubKeys;
  readonly publishEvidenceHashes: boolean;
  readonly dataDir: string;
  /** Every secret value loaded, for log scrubbing. */
  readonly secrets: readonly string[];
}

/** Parses a .env file: KEY=value lines, optional quotes, # comments. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m?.[1] || line.trimStart().startsWith("#")) continue;
    out[m[1]] = (m[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** process.env wins over .env, so CI secrets need no file. */
export function loadEnv(rootDir: string, processEnv: Env): Env {
  let fileEnv: Record<string, string> = {};
  try {
    fileEnv = parseDotEnv(readFileSync(join(rootDir, ".env"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const merged: Record<string, string | undefined> = { ...fileEnv };
  for (const [k, v] of Object.entries(processEnv)) if (v !== undefined && v !== "") merged[k] = v;
  return merged;
}

export const DEFAULT_RPM_BUDGET = 300;
export const PLAN_RPM = 500;

function parseRpm(v: string | undefined): number {
  if (v === undefined || v === "") return DEFAULT_RPM_BUDGET;
  if (!/^[1-9][0-9]*$/.test(v) || Number(v) > PLAN_RPM) throw new ConfigError(`CG_RPM_BUDGET must be an integer 1..${PLAN_RPM}`);
  return Number(v);
}

function parseProvider(v: string | undefined): ProviderChoice {
  if (v === undefined || v === "") return "key";
  if (v === "key" || v === "keyless" || v === "replay") return v;
  throw new ConfigError('CG_PROVIDER must be "key", "keyless" or "replay"');
}

export interface FingerprintFile {
  readonly v: 1;
  readonly hmac_message: string;
  readonly fingerprint: string;
}

/**
 * Builds the config and checks LEDGER_KEY against ledger/key-fingerprint.json. A mismatch or a
 * missing file stops the process: running with the wrong key would strand open calls.
 */
export function loadDataConfig(rootDir: string, env: Env, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): DataConfig {
  const provider = parseProvider(env["CG_PROVIDER"]);
  const apiKey = env["COINGECKO_API_KEY"];
  if (provider === "key" && (apiKey === undefined || apiKey === "")) throw new ConfigError("COINGECKO_API_KEY is required when CG_PROVIDER=key");
  const ledgerKey = parseLedgerKey(env["LEDGER_KEY"]);
  let fp: FingerprintFile;
  try {
    fp = JSON.parse(readFile(join(rootDir, "ledger", "key-fingerprint.json"))) as FingerprintFile;
  } catch {
    throw new ConfigError("ledger/key-fingerprint.json is missing or unreadable; refusing to run");
  }
  assertKeyFingerprint(ledgerKey, fp.fingerprint);
  const secrets = [apiKey, env["LLM_API_KEY"], env["LEDGER_KEY"], env["AGENT_SECRET_KEY"], env["RESOLVER_SECRET_KEY"]].filter((s): s is string => typeof s === "string" && s.length >= 8);
  return {
    provider,
    coingeckoApiKey: provider === "key" ? apiKey : undefined,
    rpmBudget: parseRpm(env["CG_RPM_BUDGET"]),
    ledgerKey,
    subKeys: deriveSubKeys(ledgerKey),
    publishEvidenceHashes: publishEvidenceHashes(env),
    dataDir: join(rootDir, "data"),
    secrets,
  };
}
