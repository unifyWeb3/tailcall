// Terms-safe switch (build prompt directive 5). Parsing is strict: anything but an explicit
// "true" or "false" is an error, so a typo can never silently turn publishing on or off.

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** PUBLISH_EVIDENCE_HASHES: unset or empty means false. Only "true" enables it. */
export function publishEvidenceHashes(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env["PUBLISH_EVIDENCE_HASHES"];
  if (v === undefined || v === "" || v === "false") return false;
  if (v === "true") return true;
  throw new ConfigError('PUBLISH_EVIDENCE_HASHES must be "true" or "false"');
}

/**
 * Value to write into an on-chain evidence field (evidence_root, resolution_evidence_hash).
 * Returns 32 zero bytes unless publishing is enabled, which stays off until docs/TERMS.md
 * records Coingecko's written yes.
 */
export function publishableEvidenceHash(hash: Uint8Array, publish: boolean): Uint8Array {
  return publish ? hash : new Uint8Array(32);
}
