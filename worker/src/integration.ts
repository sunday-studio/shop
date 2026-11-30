import { receiptHooks } from "./receipts/hooks";
import { reconcileList, revertList } from "./list";
import { toListItem, toSuggestion } from "./routes/list";

/** Cross-area wiring: what confirming or removing a receipt does to the shopping list (and auto-products). */
let installed = false;
export function installHooks() {
  if (installed) return; // module-global hooks: install once per isolate, not per household
  installed = true;
  receiptHooks.onConfirm = (h, receiptId) => {
    try {
      const res = reconcileList(h.db, receiptId);
      return { list: { checked: res.checked.map(toListItem), reduced: res.reduced.map(toListItem), suggestions: res.suggestions.map(toSuggestion) } };
    } catch (e) {
      console.warn("list checks on confirm", receiptId, String(e));
      return undefined;
    }
  };
  receiptHooks.onRevert = (h, receiptId) => {
    try { revertList(h.db, receiptId); } catch (e) { console.warn("revert list", receiptId, String(e)); }
  };
}
