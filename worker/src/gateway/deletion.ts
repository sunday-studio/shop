import type { Env } from "../env";
import { ts } from "../db";
import { gerr, invalid } from "./errors";

/** The phrase the app makes the user type (Go `control.DeleteConfirmText`). */
export const DELETE_CONFIRM_TEXT = "delete my account";

interface Member { household_id: string; role: "owner" | "member" }

/**
 * Delete an account now (App Store rule 5.1.1(v): in-app account deletion). Decision: no cooling-off period on the
 * free tier. The owner deletes the household too: its Durable Object storage and every R2 object under `h/<id>/` are
 * erased. Members' accounts survive and get a fresh household when they next sign in.
 */
export async function deleteAccount(env: Env, accountId: string, confirm: string, deleteHousehold: boolean) {
  if (confirm !== DELETE_CONFIRM_TEXT) throw invalid(`confirm must be "${DELETE_CONFIRM_TEXT}"`);
  const m = await env.DB.prepare("SELECT household_id, role FROM memberships WHERE account_id = ?").bind(accountId).first<Member>();
  if (m?.role === "owner" && !deleteHousehold) {
    throw gerr(409, "invalid_request", "you own a household; send delete_household: true to delete it with your account", { code: "owner_must_confirm" });
  }
  if (m?.role === "member" && deleteHousehold) throw gerr(403, "not_household_owner", "only the household owner can delete the household");

  const t = ts();
  if (m?.role === "owner") {
    // Erase the data first: if this fails the account is untouched and the request can be retried.
    const stub = env.HOUSEHOLD.get(env.HOUSEHOLD.idFromName("h:" + m.household_id));
    const res = await stub.fetch("https://household/__internal/wipe", { method: "POST", headers: { "x-shop-household": m.household_id } });
    if (res.status !== 204) throw gerr(500, "internal_error", "could not erase the household data");
  }
  const stmts = [
    env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(t, accountId),
    env.DB.prepare("DELETE FROM memberships WHERE account_id = ?").bind(accountId),
    env.DB.prepare(
      "UPDATE accounts SET status = 'deleted', deleted_at = ?, apple_sub = 'deleted:' || id, email = NULL, display_name = NULL, apple_refresh_token_enc = NULL WHERE id = ?",
    ).bind(t, accountId),
  ];
  if (m?.role === "owner") {
    stmts.push(
      env.DB.prepare("DELETE FROM memberships WHERE household_id = ?").bind(m.household_id),
      env.DB.prepare("UPDATE households SET status = 'deleted', deleted_at = ? WHERE id = ?").bind(t, m.household_id),
      env.DB.prepare("DELETE FROM invites WHERE household_id = ?").bind(m.household_id),
    );
  }
  stmts.push(env.DB.prepare("INSERT INTO audit_log (at, actor, action, subject, details) VALUES (?,?,?,?,?)").bind(t, accountId, "account.delete", m?.household_id ?? accountId, "{}"));
  await env.DB.batch(stmts);
}
