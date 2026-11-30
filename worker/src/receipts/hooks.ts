import type { Household } from "../household";

/**
 * Cross-area hooks the receipt routes call without importing other tasks' code. The owner of the area sets them:
 * - onConfirm: auto products + list reconcile (Go: Auto.ProcessReceipt, List.ReconcileReceipt); returns extra fields
 *   (`auto_products`, `list`) merged into the confirm response. Errors are logged, never fail the confirm.
 * - onRevert: put the shopping list back before a receipt goes away or a forced re-parse unconfirms it (Go: revertList).
 */
export const receiptHooks: {
  onConfirm?: (h: Household, receiptId: number) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  onRevert?: (h: Household, receiptId: number) => Promise<void> | void;
} = {};
