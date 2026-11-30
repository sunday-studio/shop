/** Thin helpers over Durable Object SQLite. Parameters bind positionally (`?`). Max 100 bound parameters per query. */

export type Row = Record<string, SqlStorageValue>;

/** Timestamps are stored as UTC, second precision: `2026-10-14T09:30:00Z` (same as the Go `store.Now`). */
export function ts(d: Date = new Date()): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}
export const now = () => ts();

export class Db {
  constructor(public sql: SqlStorage, private storage: DurableObjectStorage) {}

  all<T = Row>(q: string, ...params: unknown[]): T[] {
    return this.sql.exec(q, ...(params as SqlStorageValue[])).toArray() as T[];
  }
  one<T = Row>(q: string, ...params: unknown[]): T | null {
    return this.all<T>(q, ...params)[0] ?? null;
  }
  run(q: string, ...params: unknown[]): { rowsWritten: number } {
    const c = this.sql.exec(q, ...(params as SqlStorageValue[]));
    c.toArray();
    return { rowsWritten: c.rowsWritten };
  }
  /** INSERT and return the new rowid. */
  insert(q: string, ...params: unknown[]): number {
    this.run(q, ...params);
    return this.one<{ id: number }>("SELECT last_insert_rowid() AS id")!.id;
  }
  /** Synchronous transaction: throws roll everything back. */
  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }
}

export const isUniqueViolation = (e: unknown) => String(e).includes("UNIQUE constraint failed");
