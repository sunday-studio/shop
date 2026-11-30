import type { Context, Hono } from "hono";
import type { Household, HEnv } from "../household";
import { bad } from "../http";
import {
  ListService, PlanService, emptyInput, type Changes, type Group, type GroupInput, type GroupPatch, type GroupResult, type Input, type Item,
  type Suggestion,
} from "../list";
import { MAX_EXTRA_STOP_CENTS, MAX_MAX_STOPS } from "../list/plan";

// ---------------------------------------------------------------- request decoding (Go `decode`: unknown fields are errors)

type Obj = Record<string, unknown>;
const badJson = (m: string) => bad(`invalid JSON: ${m}`);

async function readJson(c: Context, optional = false): Promise<Obj> {
  const text = await c.req.text();
  if (optional && text.trim() === "") return {};
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw badJson(text.trim() === "" ? "EOF" : "malformed body"); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw badJson("body must be a JSON object");
  return v as Obj;
}

function fields(b: Obj, allowed: string[], what: string) {
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw badJson(`json: unknown field "${k}"`);
  void what;
}
const present = (b: Obj, k: string) => b[k] !== undefined && b[k] !== null;
function str(b: Obj, k: string): string | null {
  if (!present(b, k)) return null;
  if (typeof b[k] !== "string") throw badJson(`field "${k}" must be a string`);
  return b[k] as string;
}
function num(b: Obj, k: string, int = false): number | null {
  if (!present(b, k)) return null;
  const v = b[k];
  if (typeof v !== "number" || !Number.isFinite(v) || (int && !Number.isInteger(v))) throw badJson(`field "${k}" must be ${int ? "an integer" : "a number"}`);
  return v;
}
function boolean(b: Obj, k: string): boolean | null {
  if (!present(b, k)) return null;
  if (typeof b[k] !== "boolean") throw badJson(`field "${k}" must be a boolean`);
  return b[k] as boolean;
}

const ITEM_FIELDS = ["client_id", "group_id", "note", "product_id", "qty", "source", "text"];
function itemInput(v: unknown): Input {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw badJson("items must be objects");
  const b = v as Obj;
  fields(b, ITEM_FIELDS, "ListItemInput");
  return {
    ...emptyInput(),
    text: str(b, "text") ?? "", productId: num(b, "product_id", true), qty: num(b, "qty"), note: str(b, "note"),
    clientId: str(b, "client_id") ?? "", groupId: num(b, "group_id", true), source: str(b, "source") ?? "",
  };
}
function itemList(b: Obj): Input[] {
  if (!present(b, "items")) return [];
  if (!Array.isArray(b.items)) throw badJson(`field "items" must be an array`);
  return b.items.map(itemInput);
}

function pathId(c: Context): number {
  const raw = c.req.param("id") ?? "";
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) throw bad(`invalid id "${raw}"`);
  return n;
}

// ---------------------------------------------------------------- response shapes (Go `toListItem`, `toGroup`, ...)

export function toListItem(it: Item): Record<string, unknown> {
  const out: Record<string, unknown> = { id: it.id, text: it.text, created_at: it.created_at };
  if (it.updated_at !== null) out.updated_at = it.updated_at;
  if (it.product_id !== null) { out.product_id = it.product_id; out.product_name = it.productName; }
  if (it.qty !== null) out.qty = it.qty;
  if (it.note !== null) out.note = it.note;
  if (it.checked_at !== null) {
    out.checked_at = it.checked_at;
    out.check_source = it.check_source;
    if (it.checked_receipt_id !== null) out.checked_receipt_id = it.checked_receipt_id;
    if (it.checked_line_id !== null) out.checked_line_id = it.checked_line_id;
  }
  if (it.cheapest) out.cheapest = it.cheapest;
  if (it.group_id !== null) out.group_id = it.group_id;
  out.source = it.source;
  out.rev = it.rev;
  if (it.otherGroupIds.length > 0) out.other_group_ids = it.otherGroupIds;
  if (it.onMainList) out.on_main_list = true;
  return out;
}
const toItems = (xs: Item[]) => xs.map(toListItem);

export function toGroup(g: Group): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: g.id, name: g.name, kind: g.kind, source: g.source, sort: g.sort, created_at: g.created_at, updated_at: g.updated_at,
    rev: g.rev, item_count: g.itemCount, checked_count: g.checkedCount,
  };
  if (g.note !== null) out.note = g.note;
  if (g.external_ref !== null) out.external_ref = g.external_ref;
  if (g.archived_at !== null) out.archived_at = g.archived_at;
  if (g.items !== undefined) out.items = toItems(g.items);
  return out;
}
const toGroups = (gs: Group[]) => gs.map(toGroup);

export function toSuggestion(sg: Suggestion): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: sg.id, item_id: sg.item_id, item_text: sg.itemText, receipt_id: sg.receipt_id, line_text: sg.lineText, score: sg.score,
    reason: sg.reason, created_at: sg.created_at,
  };
  if (sg.line_id !== null) out.line_id = sg.line_id;
  return out;
}

export function registerList(app: Hono<HEnv>, h: Household) {
  const list = () => new ListService(h.db);
  const plans = () => new PlanService(h.db);
  const setRev = (c: Context, l: ListService) => c.header("X-List-Rev", String(l.rev()));
  const groupResult = (c: Context, res: GroupResult) =>
    c.json({ ...toGroup(res.group), item_ids: res.itemIds }, res.created ? 201 : 200);

  // ---- items

  app.get("/v1/list", (c) => {
    const l = list();
    setRev(c, l);
    return c.json(toItems(l.list(c.req.query("include_checked") === "true")));
  });

  app.post("/v1/list", async (c) => {
    const inp = itemInput(await readJson(c));
    const key = c.req.header("Idempotency-Key");
    if (key && inp.clientId === "") inp.clientId = key;
    const { item, created } = list().add(inp);
    return c.json(toListItem(item), created ? 201 : 200);
  });

  app.delete("/v1/list/checked", (c) => c.json({ removed: list().clearChecked() }));

  app.get("/v1/list/changes", (c) => {
    const l = list();
    let ch: Changes;
    const sinceRev = c.req.query("since_rev");
    if (sinceRev !== undefined && sinceRev !== "") {
      const rev = Number(sinceRev);
      if (!/^-?\d+$/.test(sinceRev) || !Number.isSafeInteger(rev) || rev < 0) throw bad("since_rev must be a number, 0 or more");
      ch = l.changesSinceRev(rev);
    } else {
      const s = c.req.query("since") ?? "";
      const ok = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(s) && !Number.isNaN(Date.parse(s));
      if (!ok) throw bad("since_rev (a number) or since (RFC3339, e.g. 2026-10-10T12:00:00Z) is required");
      ch = l.changes(new Date(s));
    }
    return c.json({
      items: toItems(ch.items), deleted_ids: ch.deletedIds, groups: toGroups(ch.groups), deleted_group_ids: ch.deletedGroupIds,
      rev: ch.rev, server_time: ch.serverTime, full_resync: ch.fullResync, suggestions: l.suggestions().map(toSuggestion),
    });
  });

  // ---- groups

  app.get("/v1/list/groups", (c) => {
    const l = list();
    setRev(c, l);
    const q = (k: string) => c.req.query(k) ?? "";
    return c.json(toGroups(l.listGroups(q("kind"), q("include_archived") === "true", q("include_items") === "true")));
  });

  app.post("/v1/list/groups", async (c) => {
    const b = await readJson(c);
    fields(b, ["client_id", "external_ref", "items", "kind", "name", "note", "sort", "source"], "ListGroupInput");
    const gi: GroupInput = {
      clientId: str(b, "client_id") ?? "", name: str(b, "name") ?? "", note: str(b, "note"), kind: str(b, "kind") ?? "",
      source: str(b, "source") ?? "", externalRef: str(b, "external_ref") ?? "", sort: num(b, "sort", true), items: itemList(b),
    };
    if (gi.clientId === "") gi.clientId = c.req.header("Idempotency-Key") ?? "";
    return groupResult(c, list().createGroup(gi));
  });

  app.get("/v1/list/groups/:id", (c) => c.json(toGroup(list().getGroup(pathId(c)))));

  app.patch("/v1/list/groups/:id", async (c) => {
    const id = pathId(c);
    const b = await readJson(c);
    fields(b, ["archived", "name", "note", "sort"], "ListGroupPatch");
    const p: GroupPatch = {};
    const name = str(b, "name"), note = str(b, "note"), sort = num(b, "sort", true), archived = boolean(b, "archived");
    if (name !== null) p.name = name;
    if (note !== null) p.note = note;
    if (sort !== null) p.sort = sort;
    if (archived !== null) p.archived = archived;
    return c.json(toGroup(list().updateGroup(id, p)));
  });

  app.delete("/v1/list/groups/:id", (c) => {
    const id = pathId(c);
    const v = c.req.query("items") ?? "";
    if (v !== "" && v !== "keep" && v !== "delete") throw bad("items must be keep or delete");
    const res = list().deleteGroup(id, v !== "delete");
    return c.json({ group_id: id, kept: toItems(res.kept), deleted_item_ids: res.deletedItemIds, restore_until: res.restoreUntil });
  });

  app.post("/v1/list/groups/:id/items", async (c) => {
    const id = pathId(c);
    const b = await readJson(c);
    fields(b, ["items", "source"], "ListGroupItemsInput");
    return c.json(toItems(list().addItems(id, itemList(b), str(b, "source") ?? "")));
  });

  app.post("/v1/list/groups/:id/restore", (c) => c.json(toGroup(list().restoreGroup(pathId(c)))));

  const copy = (save: boolean) => async (c: Context) => {
    const id = pathId(c);
    const b = await readJson(c, true);
    fields(b, ["client_id", "name"], "ListGroupCopyInput");
    const name = str(b, "name") ?? "";
    const cid = str(b, "client_id") ?? c.req.header("Idempotency-Key") ?? "";
    const l = list();
    return groupResult(c, save ? l.saveAsTemplate(id, name, cid) : l.instantiate(id, name, cid, ""));
  };
  app.post("/v1/list/groups/:id/instantiate", copy(false));
  app.post("/v1/list/groups/:id/save-as-template", copy(true));

  // ---- suggestions ("Looks bought?")

  app.get("/v1/list/suggestions", (c) => c.json(list().suggestions().map(toSuggestion)));
  app.post("/v1/list/suggestions/:id/accept", (c) => c.json(toListItem(list().acceptSuggestion(pathId(c)))));
  app.post("/v1/list/suggestions/:id/dismiss", (c) => {
    list().dismissSuggestion(pathId(c));
    return c.body(null, 204);
  });

  // ---- the shop plan

  app.get("/v1/list/plan", (c) => {
    const opt: { extraStopCents?: number; maxStops?: number } = {};
    const e = c.req.query("extra_stop_cents");
    if (e !== undefined && e !== "") {
      const n = Number(e);
      if (!/^-?\d+$/.test(e) || n < 0 || n > MAX_EXTRA_STOP_CENTS) throw bad(`extra_stop_cents must be 0..${MAX_EXTRA_STOP_CENTS}`);
      opt.extraStopCents = n;
    }
    const m = c.req.query("max_stops");
    if (m !== undefined && m !== "") {
      const n = Number(m);
      if (!/^-?\d+$/.test(m) || n < 1 || n > MAX_MAX_STOPS) throw bad(`max_stops must be 1..${MAX_MAX_STOPS}`);
      opt.maxStops = n;
    }
    return c.json(plans().plan(opt));
  });
  app.get("/v1/list/plan/settings", (c) => c.json(plans().settings()));
  app.patch("/v1/list/plan/settings", async (c) => {
    const b = await readJson(c);
    fields(b, ["extra_stop_cents", "max_stops"], "settings");
    return c.json(plans().updateSettings(num(b, "extra_stop_cents", true), num(b, "max_stops", true)));
  });

  // ---- single items (registered after the fixed /list/* routes)

  app.patch("/v1/list/:id", async (c) => {
    const id = pathId(c);
    return c.json(toListItem(list().update(id, itemInput(await readJson(c)))));
  });
  app.delete("/v1/list/:id", (c) => {
    list().delete(pathId(c));
    return c.body(null, 204);
  });
  app.post("/v1/list/:id/check", (c) => c.json(toListItem(list().setChecked(pathId(c), true))));
  app.post("/v1/list/:id/uncheck", (c) => c.json(toListItem(list().setChecked(pathId(c), false))));
  app.post("/v1/list/:id/move", async (c) => {
    const id = pathId(c);
    const b = await readJson(c);
    fields(b, ["group_id"], "move");
    if (!("group_id" in b)) throw bad("group_id is required (a group id, or null for the main list)");
    const v = b.group_id;
    let gid: number | null = null;
    if (v !== null) {
      if (typeof v !== "number" || !Number.isInteger(v)) throw bad("group_id must be a number or null");
      gid = v;
    }
    return c.json(toListItem(list().moveItem(id, gid)));
  });

  // ---- undo what a receipt did to the list

  app.post("/v1/receipts/:id/list-checks/undo", (c) => c.json({ restored: toItems(list().undoReceipt(pathId(c))) }));
}
