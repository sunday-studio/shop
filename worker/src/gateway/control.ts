import type { Env } from "../env";
import { ts } from "../db";
import { accountLocked, gerr, inviteInvalid, noHousehold, notFoundCode, notOwner } from "./errors";
import { DEFAULT_LIMITS, limitsFor, publicLimits, readCounters, monthKey, type Limits } from "./limits";
import { sha256Hex } from "./token";

/** Account, household, membership, device and invite logic on the control D1 (Go `hosted/control`). */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function randomCode(n: number): string {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => CROCKFORD[x % 32]).join("");
}
export const groupCode = (c: string) => c.replace(/(.{4})(?=.)/g, "$1-");
export function normalizeCode(c: string): string {
  return c.trim().toUpperCase().replace(/[- ]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}
export const hashCode = (c: string) => sha256Hex(normalizeCode(c));

export function b64url(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const INVITE_TTL_MS = 7 * 24 * 3600_000;
const MEMBER_CAP = () => DEFAULT_LIMITS.household_members;

export interface AccountRow {
  id: string; apple_sub: string; display_name: string | null; email: string | null; email_is_private: number;
  app_account_token: string; support_code: string; status: string; created_at: string;
}
export interface HouseholdRow {
  id: string; owner_account_id: string; name: string; status: string; created_at: string; limits_override: string;
}

export const getAccount = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();

export function audit(env: Env, actor: string, action: string, subject: string, details: unknown = {}) {
  return env.DB.prepare("INSERT INTO audit_log (at, actor, action, subject, details) VALUES (?,?,?,?,?)")
    .bind(ts(), actor, action, subject, JSON.stringify(details));
}

// ---- nonces ----

export async function issueNonce(env: Env): Promise<{ nonce: string; expires: string }> {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = ts(new Date(Date.now() + 10 * 60_000));
  await env.DB.prepare("INSERT INTO siwa_nonces (nonce_hash, expires_at) VALUES (?,?)").bind(await sha256Hex(nonce), expires).run();
  return { nonce, expires };
}

/** Consumes the nonce whenever it is found (a replay burns it); true when it was unused and unexpired. */
export async function consumeNonce(env: Env, nonce: string): Promise<boolean> {
  const row = await env.DB.prepare("UPDATE siwa_nonces SET used_at = ? WHERE nonce_hash = ? AND used_at IS NULL RETURNING expires_at")
    .bind(ts(), await sha256Hex(nonce)).first<{ expires_at: string }>();
  return !!row && row.expires_at > ts();
}

// ---- sign-in ----

export function displayName(given: string, family: string): string {
  given = given.trim(); family = family.trim();
  let name = given;
  if (family) name += (name ? " " : "") + [...family][0] + ".";
  return [...name].slice(0, 60).join("");
}

export interface DeviceRow { id: number; account_id: string; name: string; kind: string; created_at: string; last_used_at: string | null }

export async function signInAccount(env: Env, sub: string, email: string, isPrivate: boolean, name: string, deviceName: string, newTokenFn: () => string) {
  const t = ts();
  let acc = await env.DB.prepare("SELECT * FROM accounts WHERE apple_sub = ?").bind(sub).first<AccountRow>();
  if (acc && (acc.status === "locked" || acc.status === "disabled")) throw accountLocked();
  if (acc && acc.status !== "active") throw gerr(401, "apple_token_invalid", "account is not available");
  const created = !acc;
  const stmts: D1PreparedStatement[] = [];
  if (!acc) {
    acc = {
      id: crypto.randomUUID(), apple_sub: sub, display_name: name || null, email: email || null, email_is_private: isPrivate ? 1 : 0,
      app_account_token: crypto.randomUUID(), support_code: groupCode(randomCode(8)), status: "active", created_at: t,
    };
    stmts.push(
      env.DB.prepare("INSERT INTO accounts (id, apple_sub, display_name, email, email_is_private, app_account_token, support_code, created_at, last_login_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(acc.id, sub, acc.display_name, acc.email, acc.email_is_private, acc.app_account_token, acc.support_code, t, t),
      audit(env, "system", "account.create", acc.id),
    );
  } else {
    const sets: string[] = ["last_login_at = ?"], vals: unknown[] = [t];
    if (!acc.display_name && name) { sets.push("display_name = ?"); vals.push(name); acc.display_name = name; }
    if (email && acc.email !== email) { sets.push("email = ?", "email_is_private = ?"); vals.push(email, isPrivate ? 1 : 0); acc.email = email; acc.email_is_private = isPrivate ? 1 : 0; }
    stmts.push(env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, acc.id));
  }
  const hasHousehold = !created && !!(await env.DB.prepare("SELECT 1 AS x FROM memberships WHERE account_id = ?").bind(acc.id).first());
  if (!hasHousehold) {
    const hid = crypto.randomUUID();
    stmts.push(
      env.DB.prepare("INSERT INTO households (id, owner_account_id, created_at) VALUES (?,?,?)").bind(hid, acc.id, t),
      env.DB.prepare("INSERT INTO memberships (household_id, account_id, role, joined_at) VALUES (?,?,'owner',?)").bind(hid, acc.id, t),
      audit(env, "system", "household.create", hid, { owner: acc.id }),
    );
  }
  const token = newTokenFn();
  stmts.push(env.DB.prepare("INSERT INTO devices (account_id, token_hash, name, created_at) VALUES (?,?,?,?)").bind(acc.id, await sha256Hex(token), deviceName, t));
  const res = await env.DB.batch(stmts);
  const deviceId = res[res.length - 1].meta.last_row_id as number;
  const device: DeviceRow = { id: deviceId, account_id: acc.id, name: deviceName, kind: "device", created_at: t, last_used_at: null };
  await env.DB.prepare("INSERT INTO audit_log (at, actor, action, subject, details) VALUES (?,?,?,?,?)")
    .bind(t, acc.id, "auth.sign_in", acc.id, JSON.stringify({ device: deviceId, created })).run();
  return { created, token, device, account: acc };
}

// ---- views (Go hostedapi/views.go) ----

/** The plan of every account in the Worker: free, full access (Go state `comped`); no StoreKit. */
export function planView(role: "owner" | "member" | null, dropUpload = false) {
  const allowed = ["read", "write", "upload", "export", "leave_household", "subscribe", "delete_account"];
  if (role === "owner") allowed.splice(4, 0, "invite", "manage_household");
  return {
    state: "comped", entitlement_source: null, environment: null, is_owner: role === "owner", read_only: false, product_id: null,
    trial_ends_at: null, renews_at: null, ends_at: null, grace_until: null, auto_renew: null, read_only_since: null,
    delete_after: null, deletion_requested: false, manage_subscription_url: null,
    allowed: dropUpload ? allowed.filter((a) => a !== "upload") : allowed,
  };
}

export const FREE_PLAN_STATES = [
  { state: "none", read_only: true, allowed: ["join_household", "subscribe", "delete_account"], has_household_data: false },
  { state: "comped", read_only: false, allowed: ["read", "write", "upload", "export", "invite", "manage_household", "leave_household", "subscribe", "delete_account"], has_household_data: true },
];

export async function membershipOf(env: Env, accountId: string) {
  return env.DB.prepare("SELECT household_id, role FROM memberships WHERE account_id = ?").bind(accountId).first<{ household_id: string; role: "owner" | "member" }>();
}

export async function accountView(env: Env, acc: AccountRow, withUsage = false) {
  const m = await membershipOf(env, acc.id);
  let drop = false, usage: unknown, limits: Limits | undefined;
  if (m) {
    limits = await limitsFor(env, m.household_id);
    const c = await readCounters(env, m.household_id);
    drop = (limits.receipts_per_month > 0 && c.month >= limits.receipts_per_month)
      || (limits.receipts_per_day > 0 && c.day >= limits.receipts_per_day)
      || (limits.storage_bytes > 0 && c.storage >= limits.storage_bytes);
    if (withUsage) {
      const now = new Date();
      const members = (await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE household_id = ?").bind(m.household_id).first<{ n: number }>())!.n;
      const open = (await openInvites(env, m.household_id)).length;
      usage = {
        period: monthKey(now), resets_at: ts(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))),
        receipts_this_month: c.month, receipts_today: c.day, storage_bytes: c.storage, queued_jobs: 0, exports_today: c.exportsToday,
        open_invites: open, members, receipts_soft_limit_reached: limits.receipts_per_month_soft > 0 && c.month >= limits.receipts_per_month_soft,
      };
    }
  }
  const out: Record<string, unknown> = {
    id: acc.id, display_name: acc.display_name, email: acc.email, email_is_private: !!acc.email_is_private,
    app_account_token: acc.app_account_token, support_code: acc.support_code, role: m?.role ?? "none",
    household_id: m?.household_id ?? null, created_at: acc.created_at, plan: planView(m?.role ?? null, drop),
  };
  if (withUsage && m) { out.usage = usage; out.limits = publicLimits(limits!); }
  return out;
}

export function deviceView(d: DeviceRow, currentId: number) {
  const o: Record<string, unknown> = { id: d.id, name: d.name, created_at: d.created_at };
  if (d.last_used_at) o.last_used_at = d.last_used_at;
  o.current = d.id === currentId;
  return o;
}

interface InviteRow { id: string; household_id: string; code_hash: string; created_by: string; created_at: string; expires_at: string; used_by: string | null; used_at: string | null; revoked_at: string | null }

export async function openInvites(env: Env, householdId: string): Promise<InviteRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM invites WHERE household_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at, id",
  ).bind(householdId, ts()).all<InviteRow>();
  return results;
}

export async function householdView(env: Env, accountId: string, withInvites: boolean) {
  const m = await membershipOf(env, accountId);
  if (!m) throw noHousehold();
  const h = (await env.DB.prepare("SELECT * FROM households WHERE id = ?").bind(m.household_id).first<HouseholdRow>())!;
  const { results: members } = await env.DB.prepare(
    `SELECT m.account_id, m.role, m.joined_at, a.display_name FROM memberships m JOIN accounts a ON a.id = m.account_id
      WHERE m.household_id = ? ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.joined_at, m.account_id`,
  ).bind(h.id).all<{ account_id: string; role: string; joined_at: string; display_name: string | null }>();
  const out: Record<string, unknown> = {
    id: h.id, name: h.name, owner_account_id: h.owner_account_id, member_cap: MEMBER_CAP(), your_role: m.role, created_at: h.created_at,
    members: members.map((x) => ({ account_id: x.account_id, display_name: x.display_name, role: x.role, joined_at: x.joined_at, is_you: x.account_id === accountId })),
  };
  if (withInvites) {
    const open = await openInvites(env, h.id);
    out.pending_invites_count = open.length;
    if (m.role === "owner") out.pending_invites = open.map((i) => ({ id: i.id, created_at: i.created_at, expires_at: i.expires_at }));
  }
  return out;
}

// ---- devices ----

export async function listDevices(env: Env, accountId: string): Promise<DeviceRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, account_id, name, kind, created_at, last_used_at FROM devices WHERE account_id = ? AND revoked_at IS NULL ORDER BY id",
  ).bind(accountId).all<DeviceRow>();
  return results;
}

export async function revokeDevice(env: Env, id: number, accountId: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(ts(), id, accountId).run();
  return (r.meta.changes ?? 0) === 1;
}

// ---- invites ----

const fullError = (current: number) =>
  gerr(409, "household_full", "A household can have up to 4 people.", { limit: "household_members", limit_value: MEMBER_CAP(), current });

export async function createInvite(env: Env, ownerId: string, baseUrl: string) {
  const m = await membershipOf(env, ownerId);
  if (!m) throw noHousehold();
  if (m.role !== "owner") throw notOwner();
  const members = (await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE household_id = ?").bind(m.household_id).first<{ n: number }>())!.n;
  const open = await openInvites(env, m.household_id);
  if (members + open.length >= MEMBER_CAP()) throw fullError(members + open.length);
  if (open.length >= DEFAULT_LIMITS.open_invites) {
    throw gerr(429, "limit_reached", "A limit was reached: open_invites.", { limit: "open_invites", limit_value: DEFAULT_LIMITS.open_invites, current: open.length });
  }
  const raw = randomCode(12), code = groupCode(raw), id = crypto.randomUUID();
  const now = new Date(), created = ts(now), expires = ts(new Date(now.getTime() + INVITE_TTL_MS));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO invites (id, household_id, code_hash, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)")
      .bind(id, m.household_id, await hashCode(raw), ownerId, created, expires),
    audit(env, ownerId, "invite.create", m.household_id, { invite: id }),
  ]);
  return { id, code, url: baseUrl.replace(/\/+$/, "") + "/" + code, created_at: created, expires_at: expires };
}

export async function revokeInvite(env: Env, ownerId: string, inviteId: string) {
  const m = await membershipOf(env, ownerId);
  if (!m) throw noHousehold();
  if (m.role !== "owner") throw notOwner();
  const r = await env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND household_id = ? AND used_at IS NULL AND revoked_at IS NULL")
    .bind(ts(), inviteId, m.household_id).run();
  if ((r.meta.changes ?? 0) !== 1) throw notFoundCode();
  await audit(env, ownerId, "invite.revoke", m.household_id, { invite: inviteId }).run();
}

export async function invitePreview(env: Env, code: string) {
  const out: { valid: boolean; owner_display_name: string | null } = { valid: false, owner_display_name: null };
  const inv = await env.DB.prepare("SELECT * FROM invites WHERE code_hash = ?").bind(await hashCode(code)).first<InviteRow>();
  if (inv && !inv.used_at && !inv.revoked_at && ts() < inv.expires_at) {
    const row = await env.DB.prepare(
      "SELECT h.status, a.display_name FROM households h JOIN accounts a ON a.id = h.owner_account_id WHERE h.id = ?",
    ).bind(inv.household_id).first<{ status: string; display_name: string | null }>();
    if (row && row.status === "active") {
      out.valid = true;
      if (row.display_name) out.owner_display_name = row.display_name;
    }
  }
  return out;
}

/**
 * Join the invite's household. Check order follows the Go service: invite validity, already_in_household, household_full.
 * An owner whose own household has no other member may switch (every sign-in creates a household here).
 */
export async function acceptInvite(env: Env, accountId: string, code: string): Promise<void> {
  const acc = await getAccount(env, accountId);
  if (!acc) throw notFoundCode();
  if (acc.status !== "active") throw accountLocked();
  const hash = await hashCode(code);
  const inv = await env.DB.prepare("SELECT * FROM invites WHERE code_hash = ?").bind(hash).first<InviteRow>();
  const now = ts();
  if (!inv) throw inviteInvalid();
  const mine = await membershipOf(env, accountId);
  if (inv.used_by === accountId && mine?.household_id === inv.household_id) return; // repeat after success
  if (inv.used_at || inv.revoked_at || now >= inv.expires_at) throw inviteInvalid();
  const h = await env.DB.prepare("SELECT * FROM households WHERE id = ?").bind(inv.household_id).first<HouseholdRow>();
  if (!h || h.status !== "active") throw inviteInvalid();
  const stmts: D1PreparedStatement[] = [];
  if (mine) {
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE household_id = ?").bind(mine.household_id).first<{ n: number }>())!.n;
    if (mine.role !== "owner" || n !== 1 || mine.household_id === inv.household_id) throw gerr(409, "already_in_household", "account already belongs to a household");
    stmts.push(
      env.DB.prepare("DELETE FROM memberships WHERE household_id = ? AND account_id = ?").bind(mine.household_id, accountId),
      env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE household_id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(now, mine.household_id),
      env.DB.prepare("UPDATE households SET status = 'deleted', deleted_at = ? WHERE id = ?").bind(now, mine.household_id),
    );
  }
  const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE household_id = ?").bind(h.id).first<{ n: number }>())!.n;
  if (n >= MEMBER_CAP()) throw fullError(MEMBER_CAP());
  stmts.push(
    env.DB.prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL").bind(accountId, now, inv.id),
    env.DB.prepare("INSERT INTO memberships (household_id, account_id, role, joined_at) SELECT ?1, ?2, 'member', ?3 WHERE EXISTS (SELECT 1 FROM invites WHERE id = ?4 AND used_by = ?2)")
      .bind(h.id, accountId, now, inv.id),
    audit(env, accountId, "invite.accept", h.id, { invite: inv.id }),
  );
  const res = await env.DB.batch(stmts);
  if (!(await membershipOf(env, accountId))) throw inviteInvalid();
  void res;
}

export async function removeMember(env: Env, ownerId: string, targetId: string) {
  const m = await membershipOf(env, ownerId);
  if (!m) throw noHousehold();
  if (m.role !== "owner") throw notOwner();
  if (targetId === ownerId) throw gerr(409, "cannot_remove_owner", "the owner cannot be removed");
  const r = await env.DB.prepare("DELETE FROM memberships WHERE household_id = ? AND account_id = ? AND role = 'member'").bind(m.household_id, targetId).run();
  if ((r.meta.changes ?? 0) !== 1) throw notFoundCode();
  await audit(env, ownerId, "member.remove", m.household_id, { account: targetId }).run();
}

export async function leaveHousehold(env: Env, accountId: string) {
  const m = await membershipOf(env, accountId);
  if (!m) throw notFoundCode();
  if (m.role === "owner") throw gerr(409, "owner_cannot_leave", "the owner cannot leave");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM memberships WHERE household_id = ? AND account_id = ?").bind(m.household_id, accountId),
    audit(env, accountId, "member.leave", m.household_id),
  ]);
}

export async function handleAppleEvent(env: Env, type: string, sub: string, id: string): Promise<void> {
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO processed_notifications (notification_uuid, type, received_at) VALUES (?,?,?)")
    .bind("siwa:" + id, "siwa:" + type, ts()).run();
  if ((ins.meta.changes ?? 0) === 0) return; // duplicate
  const acc = await env.DB.prepare("SELECT * FROM accounts WHERE apple_sub = ?").bind(sub).first<AccountRow>();
  if (!acc) return;
  const t = ts();
  const stmts: D1PreparedStatement[] = [];
  switch (type) {
    case "email-disabled": stmts.push(env.DB.prepare("UPDATE accounts SET email_deliverable = 0 WHERE id = ?").bind(acc.id)); break;
    case "email-enabled": stmts.push(env.DB.prepare("UPDATE accounts SET email_deliverable = 1 WHERE id = ?").bind(acc.id)); break;
    case "consent-revoked": stmts.push(env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(t, acc.id)); break;
    case "account-deleted":
      stmts.push(
        env.DB.prepare("UPDATE accounts SET status = 'locked' WHERE id = ?").bind(acc.id),
        env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(t, acc.id),
      );
      break;
    default: return;
  }
  stmts.push(audit(env, "apple", "siwa." + type, acc.id));
  await env.DB.batch(stmts);
}
