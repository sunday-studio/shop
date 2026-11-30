import type { Household } from "../household";

/** Job kinds handled by the alarm drain. Kept apart from jobs.ts so handler modules can register without an import cycle. */
export interface JobHandler {
  run(h: Household, payload: any): Promise<void>;
  /** Runs once a job has used up its attempts (or failed permanently). */
  onFail?(h: Household, payload: any, err: unknown): Promise<void> | void;
}

export const handlers = new Map<string, JobHandler>();
export function registerJobHandler(kind: string, handler: JobHandler): void {
  handlers.set(kind, handler);
}

/** An error that is not worth retrying. */
export class PermanentError extends Error {
  readonly permanent = true;
}
