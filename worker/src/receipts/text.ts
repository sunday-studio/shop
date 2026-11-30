import { fold } from "../match";

/** Europe/Amsterdam: the zone receipts are read in (Go: Config.Location). */
export const TZ = "Europe/Amsterdam";

export function titleCaseWords(s: string): string {
  return s.toLowerCase().split(/\s+/).filter(Boolean)
    .map((p) => { const r = [...p]; r[0] = r[0].toUpperCase(); return r.join(""); }).join(" ");
}

const domainRe = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const knownChains: Record<string, string> = {
  "albert heijn": "ah.nl", ah: "ah.nl", jumbo: "jumbo.com", lidl: "lidl.nl", aldi: "aldi.nl",
  plus: "plus.nl", dirk: "dirk.nl", "dirk van den broek": "dirk.nl", coop: "coop.nl",
  spar: "spar.nl", vomar: "vomar.nl", hoogvliet: "hoogvliet.com", dekamarkt: "dekamarkt.nl",
  poiesz: "poiesz-supermarkten.nl", ekoplaza: "ekoplaza.nl", marqt: "marqt.com",
  picnic: "picnic.app", crisp: "crisp.nl", action: "action.com", kruidvat: "kruidvat.nl",
  etos: "etos.nl", hema: "hema.nl", "gall & gall": "gall.nl", gall: "gall.nl",
  makro: "makro.nl", sligro: "sligro.nl", nettorama: "nettorama.nl", boni: "boni.nl",
  "jan linders": "janlinders.nl", mcd: "mcdsupermarkt.nl", deen: "deen.nl", "ah to go": "ah.nl",
};

/** Go: logos.GuessDomain. */
export function guessDomain(name: string, chain: string): string {
  for (const s of [chain, name]) {
    const f = fold(s).trim();
    if (Object.hasOwn(knownChains, f)) return knownChains[f];
    let best = "", domain = "";
    for (const [k, d] of Object.entries(knownChains)) if (f.startsWith(k + " ") && k.length > best.length) { best = k; domain = d; }
    if (domain) return domain;
  }
  return "";
}

/** Go: logos.NormaliseDomain. Returns null when invalid. */
export function normaliseDomain(input: string): string | null {
  let s = input.toLowerCase().trim();
  if (s === "") return "";
  if (s.includes("://")) {
    try { s = new URL(s).hostname; } catch { return null; }
  }
  s = s.replace(/\/$/, "").replace(/^www\./, "");
  return domainRe.test(s) ? s : null;
}

// ---- time zone helpers (Go: time.In(loc), time.ParseInLocation) ----

function parts(d: Date, tz: string) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(d)) if (p.type !== "literal") o[p.type] = Number(p.value);
  return { y: o.year, m: o.month, d: o.day, h: o.hour, min: o.minute };
}

/** `YYYY-MM-DD` of the instant in the zone. */
export function localDayKey(d: Date, tz = TZ): string {
  const p = parts(d, tz);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** The instant of local midnight for a `YYYY-MM-DD` day (plus addDays), as a Date. */
export function localMidnight(day: string, addDays = 0, tz = TZ): Date {
  const [y, m, d] = day.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d + addDays);
  let t = wall;
  for (let i = 0; i < 2; i++) { // offset at the guess, then at the corrected instant (DST edges)
    const p = parts(new Date(t), tz);
    t = wall - (Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - t);
  }
  return new Date(t);
}

export function hasLocalTime(d: Date, tz = TZ): boolean {
  const p = parts(d, tz);
  return p.h !== 0 || p.min !== 0;
}
