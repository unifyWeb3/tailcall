import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildPath,
  EvidenceStore,
  FakeClock,
  KeylessProvider,
  KeyProvider,
  openDb,
  ProviderDisabledError,
  ReplayMissError,
  ReplayProvider,
  TransportError,
  writeFileAtomic,
  X402Provider,
  type FetchFn,
} from "../src/index.js";
import { enc, FAKE_KEY, SUBKEYS, T0, tempDir } from "./helpers.js";

function recordingFetch(status = 200): { fn: FetchFn; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ ok: true }), { status, headers: { "content-type": "application/json" } });
  };
  return { fn, calls };
}

describe("providers", () => {
  it("builds paths with encoded params and a sorted query", () => {
    expect(buildPath("/onchain/networks/{network}/pools/{address}", { network: "solana", address: "a/b", include_composition: "true", include: "dex" })).toBe(
      "/onchain/networks/solana/pools/a%2Fb?include=dex&include_composition=true",
    );
    expect(() => buildPath("/x/{id}", {})).toThrow();
  });

  it("KeyProvider sends the key only in the header, never in the URL or its JSON form", async () => {
    const f = recordingFetch();
    const p = new KeyProvider(FAKE_KEY, f.fn, new FakeClock(T0));
    const r = await p.fetch({ endpoint: "/key", params: {} });
    expect(r.status).toBe(200);
    expect(f.calls[0]!.url).toBe("https://pro-api.coingecko.com/api/v3/key");
    expect(f.calls[0]!.url).not.toContain(FAKE_KEY);
    expect(f.calls[0]!.headers["x-cg-pro-api-key"]).toBe(FAKE_KEY);
    expect(JSON.stringify(p)).not.toContain(FAKE_KEY);
  });

  it("KeyProvider maps network failures to a TransportError that does not echo details", async () => {
    const p = new KeyProvider(FAKE_KEY, async () => { throw new Error(`boom ${FAKE_KEY}`); }, new FakeClock(T0));
    const err = await p.fetch({ endpoint: "/key", params: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect(String(err)).not.toContain(FAKE_KEY);
  });

  it("KeylessProvider uses GeckoTerminal for onchain paths and the public API otherwise", () => {
    expect(KeylessProvider.url("/onchain/networks/{network}/new_pools", { network: "solana", page: "1" })).toBe("https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1");
    expect(KeylessProvider.url("/ping", {})).toBe("https://api.coingecko.com/api/v3/ping");
  });

  it("ReplayProvider returns the stored response without network and misses loudly", async () => {
    const t = tempDir();
    const db = openDb(join(t.dir, "t.db"));
    try {
      const store = new EvidenceStore(db, join(t.dir, "ev"), SUBKEYS, new FakeClock(T0));
      store.put({ provider: "key", endpoint: "/key", params: {}, status: 200, headers: {}, body: enc({ plan: "Other" }), fetchedAtMs: T0, creditCost: 1 }, writeFileAtomic);
      const r = new ReplayProvider(store);
      const got = await r.fetch({ endpoint: "/key", params: {} });
      expect(JSON.parse(new TextDecoder().decode(got.body))).toEqual({ plan: "Other" });
      expect(got.fetchedAtMs).toBe(T0);
      await expect(r.fetch({ endpoint: "/ping", params: {} })).rejects.toBeInstanceOf(ReplayMissError);
    } finally {
      db.close();
      t.cleanup();
    }
  });

  it("X402Provider is disabled", async () => {
    await expect(new X402Provider().fetch({ endpoint: "/key", params: {} })).rejects.toBeInstanceOf(ProviderDisabledError);
  });
});
