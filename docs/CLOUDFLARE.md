# Shop on Cloudflare — decisions and status

The backend (`api/`, Go) is being ported to Cloudflare Workers in `worker/`. The Go service stays as the reference
implementation and test oracle until the Worker passes the same behaviour. Decisions below were made on 2026-11-30
from the constraints in the conversation: free plan only, no Containers, hosted multi-tenant with auth, app free
on the App Store, friends-scale usage.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | **TypeScript Worker + Hono**, in `worker/`. | Go cannot run on the free plan: the WASM bundle exceeds the 3 MB limit and Containers are out. |
| 2 | **One SQLite-backed Durable Object per household** holds all household data (shops, receipts, lines, products, list, stats). | Strong consistency per household, no cross-tenant queries, SQL stays SQLite so the Go migrations and most queries port as text. Free-plan DO limits are ample for friends-scale. |
| 3 | **D1 control plane**: households, users, Apple identities, device tokens, invites, usage. | Token lookup happens before the household is known, so it cannot live in the household DO. |
| 4 | **R2 for images** (receipt photos, product images). Key `h/{household}/…`. Served through the Worker with auth. | Free 10 GB; no filesystem. |
| 5 | **Migrations: the Go `api/internal/migrations/*.sql` files, copied verbatim** into `worker/migrations/` (goose markers stripped at build). A runner applies them in order inside the DO (`PRAGMA user_version`-style table). | One schema, two implementations; the Go tests keep proving the schema. |
| 6 | **Background work uses DO alarms**, not Queues. | Queues is limited on the free plan (10k ops/day, 3 ops per message). An alarm per household drains its own job table, the same shape as the Go `jobs` package. |
| 7 | **OCR is pluggable, in this order:** (a) text recognised on the device and sent with the upload (already built: `ocr` field, Settings toggle); (b) an external PP-OCR service at `OCR_URL` (the existing `ocr/` sidecar on a cheap server); (c) none: the receipt stays `needs_review` for manual entry. | No Workers AI spend, no Containers. Device OCR is less accurate than PP-OCR on real receipts (see below), so (b) is the default quality path when a server exists. |
| 8 | **Parser is ported to TypeScript** (`worker/src/receipt/`), checked against the Go parser's golden tests (`api/internal/receipt/testdata`, `*_test.go`). | The parser is geometry-based and CPU-light (about 0.3 ms in Go). |
| 9 | **Auth: Sign in with Apple** (verify the identity token against Apple's JWKS with Web Crypto) issues an opaque device token, stored hashed in D1. The legacy password pairing flow is dropped in the hosted build. | Hosted multi-tenant only. |
| 10 | **Households map to DOs by id** (`idFromName("h:"+id)`). Members share the household's DO. | Matches the Go tenancy model (households, members, invites). |
| 11 | **Billing (Apple StoreKit server notifications) is out of scope for the first deploy.** The app is free; limits stay as defaults from `hosted/limits`. | "Payments come later". |
| 12 | **Tests: Vitest with `@cloudflare/vitest-pool-workers`**, porting the Go `httpapi` tests route by route. | Real Miniflare DO + D1 + R2 locally. |

## Free-plan limits that shape the design

- Worker: 100k requests/day, 10 ms CPU per invocation, 50 subrequests. Keep handlers thin; avoid per-request JSON
  work on large blobs (raw OCR JSON is stored, not re-parsed on reads).
- Durable Objects (SQLite): 100k requests/day, 100 bound parameters per query, 2 MB value size per row for strings
  in practice, 5 GB total storage. Batch inserts must chunk to under 100 parameters.
- R2: 10 GB, 1M Class A / 10M Class B operations per month.
- D1: 5M rows read/day, 100k rows written/day.

## Measured on real receipts (why OCR is pluggable)

13 real receipts, current parser: PP-OCR 10 clean, Apple Vision 1 clean, Apple Documents API the same recognizer as
Vision with no table structure. Apple's recognizer splits prices ("4" + ",99") and drops digits, so on-device OCR is
an opt-in experiment, not the default.

## Layout

```
worker/
  wrangler.jsonc          bindings: HOUSEHOLD (DO), DB (D1), IMAGES (R2); vars
  migrations/             household schema (copied from api/internal/migrations)
  control/                D1 control-plane schema
  src/index.ts            Worker entry: auth, route to the household DO
  src/household.ts        the Durable Object: migrations, alarms, internal router
  src/routes/*.ts         one module per domain, each exports register(app)
  src/receipt/            parser port
  test/                   Vitest suites
```

## Deploying

One-time, from `worker/` (needs a Cloudflare account; the free plan is enough):

```bash
npx wrangler login
npx wrangler d1 create shop-control          # or let `deploy` provision it: wrangler.jsonc has no database_id
npx wrangler r2 bucket create shop-images
npx wrangler d1 migrations apply shop-control --remote
npx wrangler secret put OCR_TOKEN            # only if you run the PP-OCR service
npx wrangler deploy
```

Set `OCR_URL` in `wrangler.jsonc` `vars` to the PP-OCR service (`ocr/` image on any cheap server) or leave it empty
to rely on on-device OCR only. Optional: `LOGO_DEV_TOKEN` (secret) for shop logos, `INVITE_BASE_URL` for invite links.
Point the iOS app's hosted base URL at the Worker's `*.workers.dev` URL (or a custom domain).

Household schema changes: edit `api/internal/migrations`, run `npm run sync-migrations`, deploy. Each household's DO
applies the new migration the next time it wakes. Control-plane changes: add a file to `worker/control/` and run
`wrangler d1 migrations apply shop-control --remote`.

## Status

- 2026-11-30: foundation (gateway, household DO, migrations, shops) done and tested.
- Ported with tests: parser and matcher, receipts/jobs/OCR (device text, external service, or none), categories,
  product groups, glossary/translate, shopping list and plan, stats, search, shop logos, auth/accounts/invites/limits.
- End to end on `wrangler dev` (local D1, DO, R2): 12 real receipts upload with their stored OCR, parse to the same
  totals and line counts as the Go service, confirm, create products, and search/list/stats answer.
- Worker bundle 509 KiB (133 KiB gzipped) against the 3 MB free-plan limit.
- Account deletion is immediate (no cooling-off): erases the household DO and its R2 prefix.
- Not deployed yet: a deploy needs `wrangler login` (or `CLOUDFLARE_API_TOKEN`) for your account. A `--temporary`
  preview account cannot create R2 buckets, so it cannot host this Worker.
- Known gaps (deliberate): Apple StoreKit billing and account-deletion lifecycle, exports, rate limiting, the MCP
  server, the pairing flow, data export, household transfer, StoreKit. `POST /v1/auth/apple` does not exchange the authorization code with Apple.
