// RFC 6901 JSON Pointer resolution. Used by the verifier and the browser to show that a
// claimed value really sits at evidence[pointer].

export class PointerError extends Error {
  override name = "PointerError";
}

export function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new PointerError(`pointer must start with "/": ${pointer}`);
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function escapeToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Returns the value at `pointer`, or throws PointerError if any step is missing. */
export function resolvePointer(doc: unknown, pointer: string): unknown {
  let cur: unknown = doc;
  for (const token of parsePointer(pointer)) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) throw new PointerError(`bad array index "${token}" in ${pointer}`);
      const idx = Number(token);
      if (idx >= cur.length) throw new PointerError(`index ${idx} out of range in ${pointer}`);
      cur = cur[idx];
    } else if (cur !== null && typeof cur === "object") {
      const obj = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(obj, token)) throw new PointerError(`missing key "${token}" in ${pointer}`);
      cur = obj[token];
    } else {
      throw new PointerError(`cannot descend into a scalar at "${token}" in ${pointer}`);
    }
  }
  return cur;
}
