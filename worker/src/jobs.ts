// Durable job queue in the household's SQLite `jobs` table (Go: api/internal/jobs), drained from the DO alarm.
// Semantics as in Go: claim oldest ready job (attempts+1); success -> done; PermanentError or attempts >= 3 -> failed
// and onFail runs; otherwise retry after attempt^2 * 30 s. Jobs left "running" for 10 minutes are requeued.
import type { Household } from "./household";
import type { Db } from "./db";
import { now, ts } from "./db";
import type { Env } from "./env";
import { KIND, logError, withTrace } from "./telemetry";
import { handlers, PermanentError } from "./receipts/registry";
import { requantifyOnce } from "./receipts/service"; // also registers the receipt job handlers

/** `env` and `ctx` are protected on the DO class; the household handle exposes them at runtime (TODO: make them public in household.ts). */
export const hEnv = (h: Household): Env => (h as unknown as { env: Env }).env;
const hState = (h: Household): DurableObjectState => (h as unknown as { ctx: DurableObjectState }).ctx;
export const hStorage = (h: Household): DurableObjectStorage => (h as unknown as { ctx: DurableObjectState }).ctx.storage;

export const MAX_ATTEMPTS = 3;
const STALE_AFTER_MS = 10 * 60_000;
/** Wall-clock budget of one alarm run; remaining work re-arms the alarm. */
const BUDGET_MS = 60_000;

export { PermanentError, registerJobHandler, type JobHandler } from "./receipts/registry";

/** Retry delay after the given attempt. Tests may replace it. */
export const jobConfig = { backoffMs: (attempt: number) => attempt * attempt * 30_000 };

/** Insert a job row (synchronous, safe inside `db.tx`). Call `wakeJobs` after the transaction commits. */
export function enqueueJobRow(db: Db, kind: string, payload: unknown): number {
  const t = now();
  return db.insert("INSERT INTO jobs (kind, payload, status, run_after, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)", kind, JSON.stringify(payload), t, t, t);
}

/** Make sure an alarm will fire soon (Go: Queue.Notify). */
export async function wakeJobs(h: Household, at = Date.now()): Promise<void> {
  const cur = await hStorage(h).getAlarm();
  if (cur === null || cur > at) await hStorage(h).setAlarm(at);
}

/** Insert a job and arm the alarm. Use `enqueueJobRow` + `wakeJobs` when the insert is part of a transaction. */
export async function enqueueJob(h: Household, kind: string, payload: unknown): Promise<number> {
  const id = enqueueJobRow(h.db, kind, payload);
  await wakeJobs(h);
  return id;
}

interface JobRow { id: number; kind: string; payload: string; attempts: number; run_after: string }

function claim(h: Household): JobRow | null {
  const t = now();
  return h.db.one<JobRow>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ?
     WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY id LIMIT 1) RETURNING *`, t, t);
}

/** Runs one ready job; false when none is ready. */
export async function runOne(h: Household): Promise<boolean> {
  const job = claim(h);
  if (!job) return false;
  const handler = handlers.get(job.kind);
  let payload: unknown;
  let err: unknown = null;
  if (!handler) err = new PermanentError(`no handler for job kind "${job.kind}"`);
  else {
    const attrs = { "shop.job.kind": job.kind, "shop.job.attempt": job.attempts };
    const waitUntil = (p: Promise<unknown>) => hState(h).waitUntil(p);
    try {
      payload = JSON.parse(job.payload);
      await withTrace(hEnv(h), { name: `job ${job.kind}`, attrs, kind: KIND.internal, waitUntil }, async (s) => {
        try {
          await handler.run(h, payload);
          s.attrs["shop.outcome"] = "ok";
        } catch (e) {
          s.attrs["shop.outcome"] = "error";
          logError("job attempt failed");
          throw e;
        }
      });
    } catch (e) { err = e; }
  }
  const permanent = !!err && (err as { permanent?: boolean }).permanent === true;
  if (err === null) {
    h.db.run("UPDATE jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?", now(), job.id);
  } else if (permanent || job.attempts >= MAX_ATTEMPTS) {
    console.error("job failed", job.id, job.kind, String(err));
    h.db.run("UPDATE jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?", String(err), now(), job.id);
    try { await handler?.onFail?.(h, payload, err); } catch (e) { console.error("job onFail", e); }
  } else {
    const next = ts(new Date(Date.now() + jobConfig.backoffMs(job.attempts)));
    console.warn("job retry", job.id, job.kind, String(err), (err as Error)?.stack);
    h.db.run("UPDATE jobs SET status = 'queued', run_after = ?, last_error = ?, updated_at = ? WHERE id = ?", next, String(err), now(), job.id);
  }
  return true;
}

/** Drain the household's job table; called from `Household.alarm()`. Re-arms the alarm for jobs waiting on a backoff. */
export async function runJobs(h: Household): Promise<void> {
  try { requantifyOnce(h); } catch (e) { console.warn("requantify", String(e)); }
  h.db.run("UPDATE jobs SET status = 'queued', updated_at = ? WHERE status = 'running' AND updated_at < ?", now(), ts(new Date(Date.now() - STALE_AFTER_MS)));
  const start = Date.now();
  while (Date.now() - start < BUDGET_MS) {
    if (!(await runOne(h))) break;
  }
  h.db.run("DELETE FROM jobs WHERE status = 'done' AND updated_at < ?", ts(new Date(Date.now() - 24 * 3_600_000)));
  const next = h.db.one<{ run_after: string }>("SELECT MIN(run_after) AS run_after FROM jobs WHERE status = 'queued'");
  let at = next?.run_after ? Math.max(Date.parse(next.run_after), Date.now() + 1000) : 0;
  const running = h.db.one<{ updated_at: string }>("SELECT MIN(updated_at) AS updated_at FROM jobs WHERE status = 'running'");
  if (running?.updated_at) { const stale = Date.parse(running.updated_at) + STALE_AFTER_MS + 1000; at = at ? Math.min(at, stale) : stale; }
  if (at) await hStorage(h).setAlarm(at);
}
