#!/usr/bin/env node
// Secrets guard. Leaked keys disqualify the entry, so this runs in pre-commit and in CI.
//
// Layer 1 (primary): search for the EXACT values of every secret-looking variable in .env
//   (or, in CI, the same variable names from the environment / repository secrets).
// Layer 2 (backup): patterns for key formats we use (Coingecko "CG-…", NVIDIA "nvapi-…",
//   PEM private keys, Solana keypair JSON arrays).
//
// It never prints a secret value: hits are reported as "<file>: <VARIABLE NAME>".
// Fails closed: if no secret values could be loaded, it exits 1 unless
// SECRET_SCAN_ALLOW_NO_VALUES=1 is set explicitly (e.g. on a contributor machine without .env).
//
// Usage: node scripts/secret-scan.mjs [--staged | --history] [--paths <dir|file>...]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PRIVATE)/;
const MIN_LEN = 8;
const ENV_SECRET_NAMES = ["COINGECKO_API_KEY", "LLM_API_KEY", "LEDGER_KEY", "AGENT_SECRET_KEY", "RESOLVER_SECRET_KEY"];
const PATTERNS = [
  { name: "coingecko-key-shape", re: /CG-[A-Za-z0-9]{16,}/ },
  { name: "nvidia-key-shape", re: /nvapi-[A-Za-z0-9_-]{20,}/ },
  { name: "pem-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "solana-keypair-array", re: /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/ },
];

const args = process.argv.slice(2);
const mode = args.includes("--staged") ? "staged" : args.includes("--history") ? "history" : "tree";
const extraPaths = args.includes("--paths") ? args.slice(args.indexOf("--paths") + 1).filter((a) => !a.startsWith("--")) : [];

function loadSecretValues() {
  const values = new Map();
  if (existsSync(".env")) {
    for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const v = m[2].replace(/^["']|["']$/g, "");
      if (SECRET_NAME.test(m[1]) && v.length >= MIN_LEN) values.set(m[1], v);
    }
  }
  // In CI there is no .env: the same names come from repository secrets. Only names we use,
  // so unrelated runner variables are never scanned for.
  for (const k of ENV_SECRET_NAMES) {
    const v = process.env[k];
    if (typeof v === "string" && v.length >= MIN_LEN && !values.has(k)) values.set(k, v);
  }
  return values;
}

function git(argv, opts = {}) {
  return execFileSync("git", argv, { maxBuffer: 1 << 30, ...opts });
}

function walk(p, out) {
  if (!existsSync(p)) return;
  const st = statSync(p);
  if (st.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e), out);
  else out.push(p);
}

/** Yields [label, Buffer] pairs to scan. */
function* sources() {
  if (mode === "staged") {
    const names = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).toString().split("\0").filter(Boolean);
    for (const n of names) yield [`staged:${n}`, git(["show", `:${n}`])];
    yield ["staged:commit-paths", Buffer.from(names.join("\n"))];
  } else if (mode === "history") {
    yield ["history:patches+messages", git(["log", "--all", "-p", "--format=%H%n%an%n%ae%n%B"])];
  } else {
    const names = git(["ls-files", "-co", "--exclude-standard", "-z"]).toString().split("\0").filter(Boolean);
    for (const n of names) if (existsSync(n) && statSync(n).isFile()) yield [n, readFileSync(n)];
  }
  for (const p of extraPaths) {
    const files = [];
    walk(p, files);
    for (const f of files) yield [f, readFileSync(f)];
  }
}

const values = loadSecretValues();
if (values.size === 0 && process.env.SECRET_SCAN_ALLOW_NO_VALUES !== "1") {
  console.error(`secret-scan: FAIL - no secret values loaded (.env missing and none of ${ENV_SECRET_NAMES.join("/")} in env).`);
  console.error("secret-scan: the exact-value scan cannot run. In CI, add the repository secrets; locally, create .env.");
  process.exit(1);
}

let hits = 0;
let scanned = 0;
for (const [label, buf] of sources()) {
  scanned++;
  for (const [name, v] of values) {
    if (buf.indexOf(v) !== -1) {
      console.error(`secret-scan: HIT ${label}: exact value of ${name}`);
      hits++;
    }
  }
  const text = buf.toString("latin1");
  for (const p of PATTERNS) {
    if (p.re.test(text)) {
      console.error(`secret-scan: HIT ${label}: pattern ${p.name}`);
      hits++;
    }
  }
}

const valueNote = values.size === 0 ? "exact-value scan SKIPPED (explicitly allowed)" : `exact values of ${[...values.keys()].join(", ")}`;
if (hits > 0) {
  console.error(`secret-scan: FAIL - ${hits} hit(s) in ${scanned} source(s) [${mode}]. Nothing was printed; remove the secret and rotate it.`);
  process.exit(1);
}
console.log(`secret-scan: OK - ${scanned} source(s) [${mode}], checked ${valueNote} + ${PATTERNS.length} patterns`);
