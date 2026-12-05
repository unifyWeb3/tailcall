// Page attribution check (API Terms 4.3; Coingecko team input 2026-12-05 (c)). Markup convention for
// the UI (M5/M6): every element that renders a Coingecko-sourced value carries
// data-source="coingecko", and the attribution element carries data-attribution="coingecko".
// `attributionProblems(html)` returns what is wrong with a rendered page; an empty list means the
// page passes. The UI's page tests run it on every rendered page.
import { ATTRIBUTION_MIN_FONT_PX } from "./attribution.js";

const SOURCE_MARK = /\bdata-source\s*=\s*["']coingecko["']/gi;
const ATTRIBUTION_ELEMENT = /<([a-z][\w-]*)\b([^>]*\bdata-attribution\s*=\s*["']coingecko["'][^>]*)>([\s\S]*?)<\/\1\s*>/gi;
// Case-insensitive: "CoinGecko" (brand, used in our strings) and "Coingecko" (API Terms) both pass.
const PHRASE = /powered by coingecko/i;

const textOf = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

function hidden(attrs: string): boolean {
  return (
    /\bhidden\b(?!\s*=\s*["']?false)/i.test(attrs.replace(/\bdata-[\w-]+\s*=\s*["'][^"']*["']/gi, "")) ||
    /\baria-hidden\s*=\s*["']true["']/i.test(attrs) ||
    /style\s*=\s*["'][^"']*(display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|["']))/i.test(attrs)
  );
}

function fontPx(attrs: string): number | null {
  const m = /style\s*=\s*["'][^"']*font-size\s*:\s*([\d.]+)(px|pt)/i.exec(attrs);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2]?.toLowerCase() === "pt" ? (n * 4) / 3 : n;
}

export function attributionProblems(html: string): string[] {
  const fields = (html.match(SOURCE_MARK) ?? []).length;
  if (fields === 0) return [];
  const problems: string[] = [];
  const els = [...html.matchAll(ATTRIBUTION_ELEMENT)];
  const visible = els.filter((m) => {
    const attrs = m[2] ?? "";
    const inner = m[3] ?? "";
    if (hidden(attrs)) {
      problems.push("attribution element is hidden");
      return false;
    }
    if (!PHRASE.test(textOf(inner))) {
      problems.push('attribution element does not say "Powered by CoinGecko"');
      return false;
    }
    if (!/href\s*=\s*["']https:\/\/(www\.)?coingecko\.com\//i.test(inner)) {
      problems.push("attribution element has no link to coingecko.com");
      return false;
    }
    const px = fontPx(attrs);
    if (px !== null && px < ATTRIBUTION_MIN_FONT_PX) {
      problems.push(`attribution font size ${px}px is below ${ATTRIBUTION_MIN_FONT_PX}px`);
      return false;
    }
    return true;
  });
  if (visible.length === 0) problems.unshift(`page renders ${fields} Coingecko-sourced field(s) without a visible "Powered by CoinGecko" attribution`);
  return visible.length ? [] : problems;
}
