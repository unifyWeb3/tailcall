// Shared by the pool check and the price check.
import type { openRuntime } from "@tailcall/data";

/** A Solana address: base58, 32 to 44 characters. Checked before any request is built. */
export const POOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

type Logger = Parameters<typeof openRuntime>[1];

export const silentLog = (): Logger => {
  const noop = (): void => {};
  const l: Record<string, unknown> = { level: "silent", trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, silent: noop };
  l["child"] = () => l;
  return l as unknown as Logger;
};
