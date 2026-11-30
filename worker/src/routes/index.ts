import type { Hono } from "hono";
import type { Household, HEnv } from "../household";
import { registerShops } from "./shops";
import { registerCategories } from "./categories";
import { registerProducts } from "./products";
import { registerProductGroups } from "./productgroups";
import { registerReceipts } from "./receipts";
import { registerList } from "./list";
import { registerStats } from "./stats";
import { registerSearch } from "./search";
import { registerGlossary } from "./glossary";
import { registerServerInfo } from "./serverinfo";

/** Every household-scoped route module. One module per domain, each owned by one porting task. */
export function registerAll(app: Hono<HEnv>, h: Household) {
  registerShops(app, h);
  registerCategories(app, h);
  registerProducts(app, h);
  registerProductGroups(app, h);
  registerReceipts(app, h);
  registerList(app, h);
  registerStats(app, h);
  registerSearch(app, h);
  registerGlossary(app, h);
  registerServerInfo(app, h);
}
