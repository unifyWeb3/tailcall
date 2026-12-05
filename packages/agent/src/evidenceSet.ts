// One candidate's evidence: each allowlisted fetch, schema-checked, with the parsed body read
// back from the encrypted store (so the verifier checks what was stored, not a copy in memory).
import type { CoingeckoClient, EvidenceStore } from "@tailcall/data";
import { specOf, type EvidenceName, type Target } from "./endpoints.js";

export interface EvidenceItem {
  readonly name: EvidenceName;
  /** Store id (prefix of the keyed file name) and the fetch row. */
  readonly evidenceId: string;
  readonly fetchId: number;
  readonly endpoint: string;
  readonly params: Readonly<Record<string, string>>;
  readonly status: number;
  readonly fetchedAtMs: number;
  /** HTTP 200 and the schema plus invariants passed. */
  readonly valid: boolean;
  readonly issues: readonly string[];
  readonly json: unknown;
}

export type EvidenceSet = ReadonlyMap<EvidenceName, EvidenceItem>;

export interface EvidenceDeps {
  readonly client: CoingeckoClient;
  readonly store: EvidenceStore;
}

export async function fetchEvidence(deps: EvidenceDeps, name: EvidenceName, target: Target, signal?: AbortSignal): Promise<EvidenceItem> {
  const spec = specOf(name);
  const params = spec.params(target);
  const res = await deps.client.get(spec.endpoint, params, signal ? { signal } : {});
  const row = deps.store.row(res.fetchId);
  const body = row ? deps.store.readBody(row) : res.body;
  const checked = res.status === 200 ? spec.check(body, target, res.fetchedAtMs) : { ok: false as const, issues: [`HTTP ${res.status}`] };
  deps.store.markValidity(res.fetchId, checked.ok);
  let json: unknown = null;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    json = null;
  }
  return {
    name,
    evidenceId: res.evidenceId,
    fetchId: res.fetchId,
    endpoint: spec.endpoint,
    params,
    status: res.status,
    fetchedAtMs: res.fetchedAtMs,
    valid: checked.ok,
    issues: checked.ok ? [] : checked.issues,
    json,
  };
}

/** Fetches names in order (the client paces and coalesces); a transport error aborts the set. */
export async function fetchAll(deps: EvidenceDeps, names: readonly EvidenceName[], target: Target, signal?: AbortSignal): Promise<Map<EvidenceName, EvidenceItem>> {
  const out = new Map<EvidenceName, EvidenceItem>();
  for (const n of names) out.set(n, await fetchEvidence(deps, n, target, signal));
  return out;
}

/** Oldest fetch time in the set, for the freshness gate. */
export function oldestFetchMs(set: EvidenceSet): number | undefined {
  let min: number | undefined;
  for (const it of set.values()) if (min === undefined || it.fetchedAtMs < min) min = it.fetchedAtMs;
  return min;
}
