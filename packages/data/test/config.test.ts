import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { keyFingerprint } from "@tailcall/core";
import { createLogger, DEFAULT_RPM_BUDGET, loadDataConfig, parseDotEnv } from "../src/index.js";
import { FAKE_KEY } from "./helpers.js";

const LEDGER = "05".repeat(32);
const fpFile = (fp: string) => () => JSON.stringify({ v: 1, hmac_message: "tailcall/keyid/v1", fingerprint: fp });
const goodFp = fpFile(keyFingerprint(new Uint8Array(32).fill(5)));

describe("config", () => {
  it("loads with defaults: key provider, 300 RPM, evidence hashes off", () => {
    const c = loadDataConfig("/r", { COINGECKO_API_KEY: FAKE_KEY, LEDGER_KEY: LEDGER }, goodFp);
    expect(c.provider).toBe("key");
    expect(c.rpmBudget).toBe(DEFAULT_RPM_BUDGET);
    expect(c.publishEvidenceHashes).toBe(false);
    expect(c.secrets).toContain(FAKE_KEY);
  });

  it("refuses to run when LEDGER_KEY does not match ledger/key-fingerprint.json, or the file is missing", () => {
    expect(() => loadDataConfig("/r", { COINGECKO_API_KEY: FAKE_KEY, LEDGER_KEY: "06".repeat(32) }, goodFp)).toThrow(/refusing to run/);
    expect(() => loadDataConfig("/r", { COINGECKO_API_KEY: FAKE_KEY, LEDGER_KEY: LEDGER }, () => { throw new Error("ENOENT"); })).toThrow(/refusing to run/);
  });

  it("fails loudly on bad values instead of defaulting", () => {
    const base = { COINGECKO_API_KEY: FAKE_KEY, LEDGER_KEY: LEDGER };
    for (const v of ["0", "501", "3OO", "-1", "1.5"]) expect(() => loadDataConfig("/r", { ...base, CG_RPM_BUDGET: v }, goodFp)).toThrow();
    expect(() => loadDataConfig("/r", { ...base, CG_PROVIDER: "keyed" }, goodFp)).toThrow();
    expect(() => loadDataConfig("/r", { LEDGER_KEY: LEDGER }, goodFp)).toThrow(/COINGECKO_API_KEY/);
    expect(loadDataConfig("/r", { LEDGER_KEY: LEDGER, CG_PROVIDER: "keyless" }, goodFp).coingeckoApiKey).toBeUndefined();
    expect(() => loadDataConfig("/r", { ...base, PUBLISH_EVIDENCE_HASHES: "yes" }, goodFp)).toThrow();
  });

  it("parses .env lines", () => {
    expect(parseDotEnv('A=1\n# B=2\nC="x y"\nD=\n')).toEqual({ A: "1", C: "x y", D: "" });
  });

  it("the logger scrubs exact secret values anywhere in a line", () => {
    const lines: string[] = [];
    const log = createLogger([FAKE_KEY], new Writable({ write: (c: Buffer, _e, cb) => { lines.push(c.toString()); cb(); } }));
    log.info({ headers: { "x-cg-pro-api-key": FAKE_KEY }, note: `value=${FAKE_KEY}`, nested: { deep: [FAKE_KEY] } }, `msg ${FAKE_KEY}`);
    const out = lines.join("");
    expect(out).not.toContain(FAKE_KEY);
    expect(out).toContain("***");
  });
});
