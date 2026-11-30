/** Lowercase and strip accents: "Crème Fraîche" -> "creme fraiche" (Go `match.Fold`). */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC").toLowerCase();
}

const abbreviations: Record<string, string> = {
  halfv: "halfvol", halfvolle: "halfvol", hv: "halfvol",
  vl: "vol", volle: "vol",
  ltr: "l", liter: "l",
  gr: "g", gram: "g",
  st: "stuks", stk: "stuks",
  "&": "en",
};

/** Long form of a known receipt abbreviation ("halfv" -> "halfvol"); w must already be folded. */
export function expandAbbreviation(w: string): string | undefined {
  return Object.hasOwn(abbreviations, w) ? abbreviations[w] : undefined;
}
