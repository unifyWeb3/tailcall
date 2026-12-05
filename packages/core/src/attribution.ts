// Attribution strings, copied exactly from Coingecko's attribution guide
// (https://brand.coingecko.com/resources/attribution-guide) and API Terms (5 Sept 2025).
// Brand spelling "CoinGecko" in every attribution string, as the CoinGecko team asked on 2026-12-05
// (docs/TERMS.md, input c; D61). The checks accept "Coingecko" too.
// Imported by the API and the UI so the wording exists in one place only.

export interface AttributionLine {
  readonly text: string;
  readonly href: string;
}

/** For onchain (GeckoTerminal) data, which is all of Tailcall's market data. */
export const ONCHAIN_ATTRIBUTION: AttributionLine = {
  text: "On-chain data provided by GeckoTerminal",
  href: "https://www.geckoterminal.com",
};

/** Required by the API Terms (4.3) and the team's input: "Powered by CoinGecko", legible, size 10+. */
export const API_ATTRIBUTION: AttributionLine = {
  text: "Powered by CoinGecko",
  href: "https://www.coingecko.com/en/api/",
};

/** Minimum font size the API Terms allow for the attribution, in CSS px. */
export const ATTRIBUTION_MIN_FONT_PX = 10;

/** Attached to every API response that carries Coingecko-derived values. */
export const ATTRIBUTION_FIELD = {
  attribution: [ONCHAIN_ATTRIBUTION, API_ATTRIBUTION],
  notice:
    "Data from the CoinGecko API. Tailcall is an independent project, not affiliated with or endorsed by CoinGecko.",
} as const;
