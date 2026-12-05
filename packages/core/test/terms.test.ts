// Terms checks (docs/TERMS.md, Coingecko team input 2026-12-05): page attribution and the paid
// API's own-fields-only contract.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ATTRIBUTION,
  assertOwnFieldsOnly,
  ATTRIBUTION_HEADER,
  attributionProblems,
  PAID_API_FIELDS,
  paidCallBody,
  paidCallHeaders,
  type OwnCall,
} from "../src/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const ATTR = `<footer data-attribution="coingecko"><a href="${API_ATTRIBUTION.href}">${API_ATTRIBUTION.text}</a></footer>`;
const FIELD = `<td data-source="coingecko">48,250.75</td>`;
const page = (body: string): string => `<!doctype html><html><body><main>${body}</main></body></html>`;

describe("page attribution check", () => {
  it("passes a page with Coingecko fields and a visible attribution, and a page with no such fields", () => {
    expect(attributionProblems(page(FIELD + ATTR))).toEqual([]);
    expect(attributionProblems(page("<p>Our call: p = 82%</p>"))).toEqual([]);
    // The API Terms' spelling is still accepted.
    expect(attributionProblems(page(`${FIELD}<footer data-attribution="coingecko"><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`))).toEqual([]);
    expect(attributionProblems(page(`${FIELD}<footer data-attribution="coingecko" style="font-size: 12px">Powered by CoinGecko <a href="https://www.coingecko.com/en/api/">API</a></footer>`))).toEqual([]);
  });

  it("fails a page that renders a Coingecko-sourced field without attribution", () => {
    expect(attributionProblems(page(FIELD))).toEqual(['page renders 1 Coingecko-sourced field(s) without a visible "Powered by CoinGecko" attribution']);
    expect(attributionProblems(page(FIELD + FIELD + "<footer>Tailcall</footer>"))[0]).toContain("2 Coingecko-sourced field(s)");
  });

  it("fails when the attribution is hidden, too small, unlinked or missing the phrase", () => {
    const cases = [
      `<footer data-attribution="coingecko" hidden><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`,
      `<footer data-attribution="coingecko" aria-hidden="true"><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`,
      `<footer data-attribution="coingecko" style="display:none"><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`,
      `<footer data-attribution="coingecko" class="hidden"><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`,
      `<footer data-attribution="coingecko" style="font-size: 9px"><a href="https://www.coingecko.com/en/api/">Powered by Coingecko API</a></footer>`,
      `<footer data-attribution="coingecko">Powered by Coingecko API</footer>`,
      `<footer data-attribution="coingecko"><a href="https://www.coingecko.com/en/api/">Data: Coingecko</a></footer>`,
    ];
    for (const c of cases) expect(attributionProblems(page(FIELD + c)).length, c).toBeGreaterThan(0);
  });
});

const call: OwnCall = {
  call_id: "c0ffee",
  rule: "NO_CRASH_1H",
  pool: "PoolAddr1111111111111111111111111111111111",
  t0: 1_765_130_400,
  horizon_ts: 1_765_134_000,
  p_bps: 8200,
  gates_ran: 511,
  gates_passed: 511,
  commitment: "ab".repeat(32),
  commit_signature: null,
  status: "SEALED",
  outcome: null,
  unresolvable_code: null,
};

describe("paid API: our own call and outcome only", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("never passes a Coingecko field through, whatever the input carries", () => {
    // A careless caller hands in the whole card: feature values, token text, a raw payload.
    const card = {
      ...call,
      token_untrusted: { name: "Synthetic Alpha", symbol: "SALPHA" },
      features: [{ name: "reserve_usd", value: "48250.75" }],
      narrative: { summary: "Reserve is 48250.75 USD.", claims: [] },
      payload: { data: { attributes: { reserve_in_usd: "48250.75", base_token_price_usd: "0.00042" } } },
      reserve_in_usd: "48250.75",
    };
    for (const view of ["preview", "full"] as const) {
      const body = paidCallBody(card, view);
      expect(() => assertOwnFieldsOnly(body)).not.toThrow();
      const text = JSON.stringify(body);
      for (const leak of ["48250.75", "0.00042", "Synthetic Alpha", "SALPHA", "reserve", "features", "narrative", "payload", "token"]) expect(text).not.toContain(leak);
      expect(Object.keys(body).every((k) => PAID_API_FIELDS.includes(k))).toBe(true);
    }
    // Preview hides our probability and gates; full shows them.
    expect(paidCallBody(call, "preview")).not.toHaveProperty("p_bps");
    expect(paidCallBody(call, "full")).toMatchObject({ p_bps: 8200, gates_passed: 511 });
    expect(() => assertOwnFieldsOnly({ ...paidCallBody(call, "full"), reserve_in_usd: "1" })).toThrow(/reserve_in_usd/);
  });

  it("our strings use the brand spelling: Powered by CoinGecko", () => {
    expect(API_ATTRIBUTION.text).toBe("Powered by CoinGecko");
    expect(paidCallHeaders()[ATTRIBUTION_HEADER]).toContain("Powered by CoinGecko");
    expect(paidCallBody(call, "preview").notice).toContain("CoinGecko");
    expect(paidCallBody(call, "preview").notice).not.toContain("Coingecko");
  });

  it("every response carries the attribution field and header", () => {
    for (const view of ["preview", "full"] as const) {
      const body = paidCallBody(call, view);
      expect(body.attribution.map((a) => a.text)).toContain(API_ATTRIBUTION.text);
      expect(body.attribution[1]?.text).toMatch(/powered by coingecko/i);
    }
    expect(paidCallHeaders()[ATTRIBUTION_HEADER]).toMatch(/powered by coingecko/i);
  });

  it("never proxies a request to Coingecko: building a response makes no network call", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network call from the paid API path");
    });
    vi.stubGlobal("fetch", fetchSpy);
    paidCallBody(call, "full");
    paidCallHeaders();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the paid API code imports no network layer and names no Coingecko host", () => {
    const files = [join(root, "packages/core/src/paidApi.ts")];
    // apps/api (M6) is held to the same rule once it exists.
    const api = join(root, "apps/api/src");
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : /\.tsx?$/.test(f) ? [join(d, f)] : []));
    if (existsSync(api)) files.push(...walk(api));
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/@tailcall\/data|CoingeckoClient|KeyProvider|PublicProvider|api\.coingecko\.com|pro-api\.coingecko\.com|api\.geckoterminal\.com/);
      expect(src, f).not.toMatch(/\bfetch\s*\(|from\s+["'](undici|node:http|node:https|axios)["']/);
    }
  });
});
