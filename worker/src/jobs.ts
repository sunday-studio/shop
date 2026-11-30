import type { Household } from "./household";

/** Drain the household's job table. Filled in by the receipts port. */
export async function runJobs(_h: Household): Promise<void> {}
