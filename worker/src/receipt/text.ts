/** Small helpers that reproduce Go's string and RE2 semantics where they differ from JavaScript. */

const WS = "\\t\\n\\f\\r ";

/**
 * Builds a RegExp from a Go (RE2) source. RE2's `\s` is [\t\n\f\r ] (JS also matches NBSP, BOM, ...); `\b` and `\d`
 * are ASCII in both engines. The rest of the syntax used by the parser is shared.
 */
export function goRe(src: string, flags = ""): RegExp {
  let out = "";
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      const n = src[i + 1]!;
      i++;
      if (n === "s") out += inClass ? WS : `[${WS}]`;
      else if (n === "S") out += inClass ? "\\S" : `[^${WS}]`;
      else out += c + n;
      continue;
    }
    if (c === "[" && !inClass) inClass = true;
    else if (c === "]" && inClass) inClass = false;
    out += c;
  }
  return new RegExp(out, flags);
}

const UNICODE_SPACE = /[\t\n\v\f\r \u0085   - \u2028\u2029  　]+/;
const EDGE_SPACE = /^[\t\n\v\f\r \u0085   - \u2028\u2029  　]+|[\t\n\v\f\r \u0085   - \u2028\u2029  　]+$/g;

/** strings.Fields */
export function fields(s: string): string[] {
  return s.split(UNICODE_SPACE).filter((x) => x !== "");
}

/** strings.TrimSpace */
export function trimSpace(s: string): string {
  return s.replace(EDGE_SPACE, "");
}

/** strings.Trim(s, cutset) */
export function trimSet(s: string, cutset: string): string {
  let a = 0, b = s.length;
  while (a < b && cutset.includes(s[a]!)) a++;
  while (b > a && cutset.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** Go: int64(v) after adding 0.5 away from zero, i.e. rounds half away from zero. */
export function roundHalfAway(v: number): number {
  return Math.trunc(v < 0 ? v - 0.5 : v + 0.5);
}
