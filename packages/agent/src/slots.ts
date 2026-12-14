// The model writes no numbers. It writes {{feature_name}} slots; this fills them from the
// features code computed. Raw model text that holds a digit, %, $, an address-like run, an
// amount-quantifier word or an unknown slot is rejected, and the card falls back to a template.
import type { Feature } from "./featurizer.js";

const SLOT = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
const QUANTIFIERS = /\b(all|entire|every|none|whole)\b/i;

/** Mirrors the check page's value formatting (apps/web/public/app.js usdValue/pctValue): USD as
 *  dollars with two decimals, % with one. Other units (count, score 0-100, yes/no, id) are type
 *  labels, not units, so the bare value is used. */
function formatFeature(f: Feature): string | null {
  if (f.value === null || f.value === "") return null;
  const n = Number(f.value);
  if (f.kind === "numeric" && Number.isFinite(n)) {
    if (f.unit === "USD") return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (f.unit === "%") return `${n.toFixed(1)}%`;
    return f.value;
  }
  return f.value;
}

export type SlotResult = { ok: true; text: string } | { ok: false; reason: string };

export function fillSlots(text: string, features: readonly Feature[]): SlotResult {
  // Slot names are checked for digits after the slots are set aside, so a name like gt_score_1 is
  // still caught only if it is not a feature; the raw text outside slots must hold no digit.
  const outside = text.replace(SLOT, "");
  if (/\d/.test(outside)) return { ok: false, reason: "contains a digit" };
  if (/[%$]/.test(outside)) return { ok: false, reason: "contains % or $" };
  if (BASE58_RUN.test(outside)) return { ok: false, reason: "contains an address-like run" };
  const q = QUANTIFIERS.exec(outside);
  if (q) return { ok: false, reason: `uses the word "${(q[1] ?? "").toLowerCase()}"` };
  const byName = new Map(features.map((f) => [f.name, f] as const));
  let bad: string | null = null;
  const filled = text.replace(SLOT, (_m, name: string) => {
    const f = byName.get(name);
    const v = f ? formatFeature(f) : null;
    if (v === null) bad ??= f ? `slot ${name} has no value` : `unknown slot ${name}`;
    return v ?? "";
  });
  return bad !== null ? { ok: false, reason: bad } : { ok: true, text: filled };
}
