// pnpm purge [--all]: deletes cached Coingecko payloads older than 24 h, or every payload.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createLogger, loadDataConfig, loadEnv, openRuntime } from "../index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const cfg = loadDataConfig(root, { ...loadEnv(root, process.env), CG_PROVIDER: "replay" });
const rt = openRuntime(cfg, createLogger(cfg.secrets, undefined, "warn"));
try {
  const all = process.argv.includes("--all");
  const r = all ? rt.store.purgeAll() : rt.store.purge();
  console.log(JSON.stringify({ mode: all ? "all" : "older-than-24h", files_deleted: r.filesDeleted, rows_marked_purged: r.rowsMarked }));
} finally {
  rt.close();
}
