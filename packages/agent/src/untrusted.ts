// Engineering rule 11 and build prompt section 7.7: attacker-controlled text (token names,
// symbols, any string Coingecko relays from token creators) is truncated to 200 characters and
// stripped of control characters before it is stored or shown. It is never sent to a model (D55).

export const UNTRUSTED_MAX_CHARS = 200;

// C0/C1 controls, DEL, zero-width and bidi overrides, line/paragraph separators, BOM.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2064\u2066-\u2069\ufeff]/g;

export function sanitizeUntrusted(s: string): string {
  const cleaned = s.normalize("NFKC").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  // Truncate by code point so a surrogate pair is never split.
  return Array.from(cleaned).slice(0, UNTRUSTED_MAX_CHARS).join("");
}
