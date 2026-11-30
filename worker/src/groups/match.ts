/** Name normalisation and fuzzy scoring used for product-group suggestions (Go `match.Normalise` / `match.Score`). */
import { fold } from "../glossary/fold";

const abbreviations: Record<string, string> = {
  halfv: "halfvol", halfvolle: "halfvol", hv: "halfvol", vl: "vol", volle: "vol", ltr: "l", liter: "l",
  gr: "g", gram: "g", st: "stuks", stk: "stuks", "&": "en",
};

const moneyToken = /(^|\s)-?€?\d+[.,]\d{2}-?(\s|$)/g;
const nonWord = /[^a-z0-9%.,/ ]+/g;

export function normalise(s: string): string {
  s = fold(s).replaceAll("&", " en ").replace(moneyToken, " ").replace(nonWord, " ");
  const words = s.split(/\s+/).filter(Boolean).map((w) => {
    w = w.replace(/^[.,/]+|[.,/]+$/g, "");
    return Object.hasOwn(abbreviations, w) ? abbreviations[w] : w;
  });
  return words.join(" ").split(/\s+/).filter(Boolean).join(" ");
}

function jaroWinkler(a: string, b: string): number {
  const ra = [...a], rb = [...b];
  const la = ra.length, lb = rb.length;
  if (la === 0 || lb === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Array<boolean>(la).fill(false), mb = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - window), hi = Math.min(lb, i + window + 1);
    for (let j = lo; j < hi; j++) {
      if (!mb[j] && ra[i] === rb[j]) { ma[i] = mb[j] = true; matches++; break; }
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0, k = 0;
  for (let i = 0; i < la; i++) {
    if (!ma[i]) continue;
    while (!mb[k]) k++;
    if (ra[i] !== rb[k]) transpositions++;
    k++;
  }
  const m = matches;
  const jaro = (m / la + m / lb + (m - transpositions / 2) / m) / 3;
  let prefix = 0;
  for (let i = 0; i < Math.min(4, la, lb) && ra[i] === rb[i]; i++) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

function levenshtein(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

function ratio(a: string, b: string): number {
  const ra = [...a], rb = [...b];
  const total = ra.length + rb.length;
  return total === 0 ? 1 : (total - levenshtein(ra, rb)) / total;
}

function tokenSetRatio(a: string, b: string): number {
  const ta = new Set(a.split(/\s+/).filter(Boolean)), tb = new Set(b.split(/\s+/).filter(Boolean));
  const inter = [...ta].filter((t) => tb.has(t)).sort();
  const onlyA = [...ta].filter((t) => !tb.has(t)).sort();
  const onlyB = [...tb].filter((t) => !ta.has(t)).sort();
  const base = inter.join(" ");
  const sa = (base + " " + onlyA.join(" ")).trim();
  const sb = (base + " " + onlyB.join(" ")).trim();
  let best = ratio(sa, sb);
  if (base !== "") best = Math.max(best, ratio(base, sa), ratio(base, sb));
  return best;
}

/** 0.6 Jaro-Winkler + 0.4 token-set ratio of two normalised strings, in [0,1]. */
export function score(a: string, b: string): number {
  if (a === "" || b === "") return 0;
  if (a === b) return 1;
  return 0.6 * jaroWinkler(a, b) + 0.4 * tokenSetRatio(a, b);
}
