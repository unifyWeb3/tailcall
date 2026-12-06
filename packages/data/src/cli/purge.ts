// pnpm purge [--all]: deletes cached Coingecko payloads older than 24 h, or every payload, in
// data/ and in the probe store data/probe/ (D67) when it exists (purgeStores).
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createLogger, loadDataConfig, loadEnv, purgeStores, realClock } from "../index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const cfg = loadDataConfig(root, { ...loadEnv(root, process.env), CG_PROVIDER: "replay" });
for (const r of purgeStores(cfg, createLogger(cfg.secrets, undefined, "warn"), process.argv.includes("--all"), realClock)) console.log(JSON.stringify(r));
