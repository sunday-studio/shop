import { goRe } from "./text";

// The year may be glued to the time when OCR drops the space ("07-10-202618:44"), so a 4-digit year needs no trailing boundary.
const dateRe = goRe(String.raw`\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2}|\d{2}\b)`, "g");
// Time right after the date (space optional), else anywhere later on the row.
const timeNextRe = goRe(String.raw`^\s*([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.]([0-5]\d))?`);
const timeRe = goRe(String.raw`\b([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.]([0-5]\d))?\b`);

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock fields of an instant in `tz`, as a Date whose UTC fields hold them. */
function wallClock(tz: string, ms: number): number {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}

/** UTC offset (ms) of `tz` at the instant `ms`. */
function offsetAt(tz: string, ms: number): number {
  return wallClock(tz, Math.floor(ms / 1000) * 1000) - Math.floor(ms / 1000) * 1000;
}

/** time.Date(y, mo, d, hh, mm, ss, 0, tz) as a UTC instant in ms (fields may overflow and are normalised). */
export function zonedToUtc(tz: string, y: number, mo: number, d: number, hh: number, mm: number, ss: number): number {
  const local = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const o1 = offsetAt(tz, local);
  let utc = local - o1;
  const o2 = offsetAt(tz, utc);
  if (o2 !== o1) utc = local - o2;
  return utc;
}

/** now.AddDate(-2, 0, 0) in `tz`, normalised like Go (29 Feb -> 1 Mar). */
function twoYearsAgo(tz: string, nowMs: number): number {
  const w = new Date(wallClock(tz, nowMs));
  return zonedToUtc(tz, w.getUTCFullYear() - 2, w.getUTCMonth() + 1, w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds());
}

/**
 * First plausible dd-mm-yyyy date (with an optional HH:MM on the same row) in `tz`, as a UTC Date. Dates in the future
 * or more than two years before `now` are rejected as misreads. (Go: FindDate)
 */
export function findDate(rows: string[], tz: string, now: Date): Date | null {
  const nowMs = now.getTime();
  for (const row of rows) {
    dateRe.lastIndex = 0;
    for (const m of row.matchAll(dateRe)) {
      const d = Number(m[1]), mo = Number(m[2]);
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      if (d < 1 || d > 31 || mo < 1 || mo > 12) continue;
      let hh = 0, mm = 0, ss = 0;
      const rest = row.slice(m.index! + m[0].length);
      const tm = timeNextRe.exec(rest) ?? timeRe.exec(rest);
      if (tm) {
        hh = Number(tm[1]);
        mm = Number(tm[2]);
        if (tm[3]) ss = Number(tm[3]);
      }
      if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d) continue; // e.g. 31-02 normalised into March
      const t = zonedToUtc(tz, y, mo, d, hh, mm, ss);
      if (t > nowMs + 24 * 3600 * 1000 || t < twoYearsAgo(tz, nowMs)) continue;
      return new Date(t);
    }
  }
  return null;
}
