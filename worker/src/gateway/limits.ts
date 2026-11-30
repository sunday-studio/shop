import type { Env } from "../env";
import { ApiError, problem } from "../http";
import { gerr } from "./errors";

/** Per-household limits. A value of 0 or less means no limit (JSON null). Go: `hosted/limits`. */
export interface Limits {
  household_members: number;
  max_upload_bytes: number;
  receipts_per_month: number;
  receipts_per_month_soft: number;
  receipts_per_day: number;
  storage_bytes: number;
  max_queued_jobs: number;
  exports_per_day: number;
  open_invites: number;
  concurrent_requests: number;
}

export const DEFAULT_LIMITS: Limits = {
  household_members: 4, max_upload_bytes: 10 << 20,
  receipts_per_month: 300, receipts_per_month_soft: 150, receipts_per_day: 25,
  storage_bytes: 2 * 1024 ** 3, max_queued_jobs: 50, exports_per_day: 3, open_invites: 5,
  concurrent_requests: 16,
};

const PUBLIC_KEYS = ["household_members", "max_upload_bytes", "receipts_per_month", "receipts_per_month_soft",
  "receipts_per_day", "storage_bytes", "max_queued_jobs", "exports_per_day", "open_invites"] as const;

/** The limits object of server-info and /v1/account: null for unlimited. */
export function publicLimits(l: Limits): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const k of PUBLIC_KEYS) out[k] = l[k] > 0 ? l[k] : null;
  return out;
}

/** Merge households.limits_override (JSON, number replaces, null = unlimited) over the defaults. */
export function applyOverride(base: Limits, raw: string | null | undefined): Limits {
  if (!raw) return base;
  let m: Record<string, number | null>;
  try { m = JSON.parse(raw); } catch { return base; }
  const out = { ...base };
  for (const k of Object.keys(out) as (keyof Limits)[]) {
    if (k in m) out[k] = m[k] === null ? 0 : Number(m[k]);
  }
  return out;
}

export async function limitsFor(env: Env, householdId: string): Promise<Limits> {
  const row = await env.DB.prepare("SELECT limits_override FROM households WHERE id = ?").bind(householdId).first<{ limits_override: string }>();
  return applyOverride(DEFAULT_LIMITS, row?.limits_override);
}

export const monthKey = (d: Date) => d.toISOString().slice(0, 7);
export const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const monthResetsAt = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().replace(/\.\d{3}Z$/, "Z");
const dayResetsAt = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString().replace(/\.\d{3}Z$/, "Z");
const over = (v: number, limit: number) => limit > 0 && v > limit;

function limitError(limit: string, value: number, current: number, resetsAt?: string, fileTooLarge = false): ApiError {
  const extra: Record<string, unknown> = { limit, limit_value: value, current };
  if (resetsAt) extra.resets_at = resetsAt;
  return fileTooLarge
    ? gerr(413, "file_too_large", "That photo is larger than the maximum size.", extra)
    : gerr(429, "limit_reached", "A limit was reached: " + limit + ".", extra);
}

export interface Counters { month: number; day: number; storage: number; exportsToday: number }

export async function readCounters(env: Env, householdId: string, at = new Date()): Promise<Counters> {
  const { results } = await env.DB.prepare(
    "SELECT period, metric, value FROM usage_counters WHERE household_id = ?1 AND period IN (?2, ?3, 'gauge')",
  ).bind(householdId, monthKey(at), dayKey(at)).all<{ period: string; metric: string; value: number }>();
  const c: Counters = { month: 0, day: 0, storage: 0, exportsToday: 0 };
  for (const r of results) {
    if (r.metric === "receipts" && r.period === monthKey(at)) c.month = r.value;
    else if (r.metric === "receipts" && r.period === dayKey(at)) c.day = r.value;
    else if (r.metric === "storage_bytes" && r.period === "gauge") c.storage = r.value;
    else if (r.metric === "exports" && r.period === dayKey(at)) c.exportsToday = r.value;
  }
  return c;
}

const ADD = `INSERT INTO usage_counters (household_id, period, metric, value) VALUES (?1, ?2, ?3, MAX(0, ?4))
  ON CONFLICT (household_id, period, metric) DO UPDATE SET value = MAX(0, value + ?4)`;

function bump(env: Env, householdId: string, at: Date, size: number, sign: 1 | -1) {
  return [
    env.DB.prepare(ADD).bind(householdId, monthKey(at), "receipts", sign),
    env.DB.prepare(ADD).bind(householdId, dayKey(at), "receipts", sign),
    env.DB.prepare(ADD).bind(householdId, "gauge", "storage_bytes", sign * size),
  ];
}

/**
 * The upload guard (Go `limits.Meter.CheckUpload` + `RecordReceipt` + `Release`). Checks one receipt photo of
 * `bytes` against file size, receipts per month and per day, and storage; on success the usage is counted and
 * `finish(false)` undoes it after a failed upload. The queue-length check lives with the jobs (household DO).
 */
export async function uploadGuard(
  env: Env, householdId: string, bytes: number,
): Promise<{ ok: true; finish(success: boolean): Promise<void> } | { ok: false; response: Response }> {
  const refuse = (e: ApiError) => ({ ok: false as const, response: problem(e) });
  const l = await limitsFor(env, householdId);
  if (over(bytes, l.max_upload_bytes)) return refuse(limitError("max_upload_bytes", l.max_upload_bytes, bytes, undefined, true));
  const at = new Date();
  const c = await readCounters(env, householdId, at);
  if (over(c.month + 1, l.receipts_per_month)) return refuse(limitError("receipts_per_month", l.receipts_per_month, c.month, monthResetsAt(at)));
  if (over(c.day + 1, l.receipts_per_day)) return refuse(limitError("receipts_per_day", l.receipts_per_day, c.day, dayResetsAt(at)));
  if (over(c.storage + bytes, l.storage_bytes)) return refuse(limitError("storage_bytes", l.storage_bytes, c.storage));
  await env.DB.batch(bump(env, householdId, at, bytes, 1));
  let done = false;
  return {
    ok: true,
    async finish(success: boolean) {
      if (success || done) return;
      done = true;
      await env.DB.batch(bump(env, householdId, at, bytes, -1));
    },
  };
}
