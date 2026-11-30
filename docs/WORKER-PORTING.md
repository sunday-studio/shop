# Porting the Go API to the Worker — conventions

Read `docs/CLOUDFLARE.md` first. The Go service in `api/` is the specification; the Worker in `worker/` must behave
the same over HTTP. Work in your own files only (listed in your brief); `src/routes/index.ts` already registers every
module, so you never edit it.

## Mental model
- `src/index.ts` (gateway) authenticates the device token and forwards the request to the household's Durable Object.
- `src/household.ts` is the DO: `h.db` is the household SQLite (migrations from `api/internal/migrations`, already
  applied), `h.env` has the bindings (`IMAGES` R2, `OCR_URL`, `DB` = control D1), `h.ctx.storage` for alarms.
- Route modules export `registerX(app: Hono<HEnv>, h: Household)` and call `app.get/post/...("/v1/...")`.
  The authenticated caller is `c.get("caller")` (household id, account id, device).
- Reuse the SQL from `api/internal/store/queries/*.sql` (sqlc input) as text: it is SQLite and runs unchanged. Wrap
  sqlc named args (`sqlc.arg`, `sqlc.narg`) into positional `?` yourself.

## Rules
1. **Same HTTP contract.** Status codes, problem+json bodies (`throw bad(...)`, `notFound()`, `conflict(...)`,
   `new ApiError(status, title, detail, code)`), field names and omitted-null behaviour must match the Go handlers
   and `openapi.yaml` (Go structs use `omitempty` on pointer fields: omit null columns, as `routes/shops.ts` does).
2. **Timestamps** are stored `YYYY-MM-DDTHH:MM:SSZ` (`now()` / `ts()` in `src/db.ts`). Money is integer cents.
3. **Limits:** at most 100 bound parameters per statement (chunk big inserts/IN lists); a request has 10 ms CPU on
   the free plan, so no heavy per-request loops over thousands of rows; no filesystem.
4. **Images** live in R2 (`h.env.IMAGES`) under `h/<householdId>/…`; the DB column keeps the key.
5. **Transactions:** `h.db.tx(() => …)` is synchronous. Do not `await` inside it. Fetches (OCR, OpenFoodFacts) happen
   outside transactions.
6. **Background work** uses the `jobs` table + `h.ctx.storage.setAlarm`; see `src/jobs.ts` (owned by the receipts
   task, which provides `enqueueJob`).
7. **Tests:** port the matching Go tests (`api/internal/httpapi/*_test.go`, package tests) to Vitest in
   `worker/test/<area>.test.ts` using `test/helpers.ts` (`newWorld()` gives a household + token; `api(world)(method,
   path, body)` calls through the gateway). Run `npx vitest run test/<yourfile>` and `npx tsc --noEmit`.
8. **No git commands.** The coordinator commits. Do not touch other tasks' files; if you need something from
   another area, code against the interface named in your brief and note it in your final report.
9. Keep it simple: no new dependencies unless unavoidable (Hono is available). Free-plan constraints win over
   fidelity: if a Go feature cannot run on Workers (filesystem cache, goroutines), implement the closest equivalent
   (R2, alarms, `ctx.waitUntil`) and say so in your report.

## Final report (keep it short)
What you ported, what you deliberately skipped and why, test status, and any contract you need from another task.
