// Attribution strings, copied exactly from Coingecko's attribution guide
// (https://brand.coingecko.com/resources/attribution-guide) and API Terms (5 Sept 2025).
// Coingecko's own pages spell the brand "Coingecko"; keep that spelling.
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

/** Required by the API Terms: "Powered by Coingecko", legible, font size 10 or larger. */
export const API_ATTRIBUTION: AttributionLine = {
  text: "Powered by Coingecko API",
  href: "https://www.coingecko.com/en/api/",
};

/** Minimum font size the API Terms allow for the attribution, in CSS px. */
export const ATTRIBUTION_MIN_FONT_PX = 10;

/** Attached to every API response that carries Coingecko-derived values. */
export const ATTRIBUTION_FIELD = {
  attribution: [ONCHAIN_ATTRIBUTION, API_ATTRIBUTION],
  notice:
    "Data from the Coingecko API. Tailcall is an independent project, not affiliated with or endorsed by Coingecko.",
} as const;
