/** Calendar maths in an IANA time zone (the Go service ran in `cfg.Location`; the Worker defaults to Amsterdam). */

export const DEFAULT_TZ = "Europe/Amsterdam";

export interface Civil { y: number; m: number; d: number }

const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    fmts.set(tz, f);
  }
  return f;
}

function parts(ms: number, tz: string) {
  const o: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = Number(p.value);
  return o;
}

/** Local calendar date of an instant. */
export function civilOf(ms: number, tz: string): Civil {
  const p = parts(ms, tz);
  return { y: p.year, m: p.month, d: p.day };
}

function offsetMs(ms: number, tz: string): number {
  const p = parts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant of local midnight on a civil date. */
export function midnight(c: Civil, tz: string): number {
  const guess = Date.UTC(c.y, c.m - 1, c.d);
  return guess - offsetMs(guess - offsetMs(guess, tz), tz);
}

export function addDays(c: Civil, n: number): Civil {
  const dt = new Date(Date.UTC(c.y, c.m - 1, c.d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** [ISO year, ISO week] of a civil date. */
export function isoWeek(c: Civil): [number, number] {
  const dt = new Date(Date.UTC(c.y, c.m - 1, c.d));
  dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7) + 3); // the Thursday of this week
  const year = dt.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((dt.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return [year, week];
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const dateKey = (c: Civil) => `${pad(c.y, 4)}-${pad(c.m)}-${pad(c.d)}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthKey = (c: Civil) => `${pad(c.y, 4)}-${pad(c.m)}`;
export const monthLabel = (c: Civil) => `${MONTHS[c.m - 1]} ${c.y}`;

/** `YYYY-MM-DD` (strict, a real date) or null. */
export function parseDateOnly(v: string): Civil | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const c = { y: +m[1], m: +m[2], d: +m[3] };
  const back = addDays(c, 0);
  return back.y === c.y && back.m === c.m && back.d === c.d ? c : null;
}

/** Go's math.Round: halves round away from zero. */
export const goRound = (x: number) => (x < 0 ? -Math.round(-x) : Math.round(x));
