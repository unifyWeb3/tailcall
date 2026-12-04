// Structured JSON logs (pino). Two layers of redaction: known header and field paths, and a
// final pass over every serialized line that replaces the exact value of each secret with ***.
import { pino, type DestinationStream, type Logger } from "pino";

export const REDACT_PATHS = [
  'headers["x-cg-pro-api-key"]',
  '*.headers["x-cg-pro-api-key"]',
  "apiKey",
  "*.apiKey",
  "ledgerKey",
  "*.ledgerKey",
  "authorization",
  "*.authorization",
];

export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join("***");
  return out;
}

export function createLogger(secrets: readonly string[], destination?: DestinationStream, level = "info"): Logger {
  const live = secrets.filter((s) => s.length >= 8);
  return pino(
    {
      level,
      base: { app: "tailcall" },
      redact: { paths: REDACT_PATHS, censor: "***" },
      hooks: { streamWrite: (line: string) => scrub(line, live) },
    },
    destination ?? pino.destination(1),
  );
}
