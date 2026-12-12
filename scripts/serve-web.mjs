// Local preview of the check page: serves apps/web/public and routes /api/check to the bundled
// function (apps/web/api/check.mjs, built by `pnpm web:build`). Variables come from .env through
// `node --env-file-if-exists=.env` (see `pnpm web:dev`). Listens on 127.0.0.1 only.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../apps/web/", import.meta.url));
const pub = join(root, "public");
const { default: check } = await import(new URL("../apps/web/api/check.mjs", import.meta.url).href);
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
const port = Number(process.env["PORT"] ?? 3000);

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path === "/api/check") return check(req, res);
  const file = normalize(join(pub, path === "/" ? "index.html" : decodeURIComponent(path)));
  if (!file.startsWith(pub + sep)) { res.statusCode = 403; return res.end(); }
  try {
    const body = await readFile(file);
    res.setHeader("content-type", types[extname(file)] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`web:dev on http://localhost:${port}`));
