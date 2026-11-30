import type { Db } from "../db";
import { ListService } from "./service";
import "./receipt";

export * from "./service";
export * from "./receipt";
export { PlanService, setPairSuggestionSource } from "./plan";

/**
 * Entry points for the receipts module (Go `shopping.Service.ReconcileReceipt` / `RevertReceipt`):
 *   confirm a receipt   -> reconcileList(db, receiptId)
 *   delete/unconfirm it -> revertList(db, receiptId)
 * They never throw for list problems the caller cannot fix; callers should still wrap them so a list failure
 * never fails the confirm (Go: TestListStepFailureNeverFailsConfirm).
 */
export const reconcileList = (db: Db, receiptId: number) => new ListService(db).reconcileReceipt(receiptId);
export const revertList = (db: Db, receiptId: number) => new ListService(db).revertReceipt(receiptId);
