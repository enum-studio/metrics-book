# apps/api

The Hono app on Node 24, and the only process the internet can reach. It
mounts Better Auth on `/api/auth/*`, the MCP connector on `/api/mcp`, the
REST API on `/api/v1`, and serves the built SPA and docs as static files.

Standards: `docs/standards/typescript.md`. Boundaries B1 to B3 and B6 of
`docs/security/threat_model.md` run through this package.

## Where things go

- `src/app.ts`: `createApp(deps)`, so a test builds the app with its own
  database pool. `src/main.ts` serves it.
- `src/config.ts`: the environment, read once at start. Start-up fails
  naming the variable that is missing or malformed.
- `src/http/`: middleware, and the public-paths list.
- `src/services/`: the one service layer. MCP tools, REST routes and ops
  routes are thin adapters over it, so every caller reaches data the same
  way.
- `src/rest/`: authenticated `/api/v1` adapters, validation and OpenAPI shapes.
- `src/mcp/tools/`: the read-only connector adapters over the services.
- `src/embedding/`: query embeddings through the guarded fetcher, their
  memory cache, prices and usage records. Document embeddings run in jobs.
- `src/semantic/`: the only code that talks to anfra (`SemanticEngine`).
- `src/db/schema.ts` and `drizzle/`: the app database. This package owns
  every migration of it, the grants included. A PR that adds or changes a
  migration also runs `src/db/ops-upgrade_security_test.ts`,
  `src/db/sync-schema_security_test.ts` and
  `stack/runner/tests/jobs/restore_test_security_test.py` in Docker before it is
  sent; the fast suite checks only that the four pinned migration lists name the
  new tag. In a check with more than one condition, write a range as two
  comparisons (`x >= 0 and x <= 3`), never `between`: the restore test compares
  the schema text, and a restored database writes `between` with other brackets.
  Every table, index, constraint, function and view a migration creates also
  goes in restore's `TABLES`, `INDEXES`, `CONSTRAINTS`, `FUNCTIONS` or `VIEWS`
  (`stack/runner/src/metrics_book_runner/restore.py`), or restore refuses every
  later backup; `stack/runner/tests/restore_inventory_security_test.py`
  checks that in the light gate, from the migration files alone.
- Tests beside the code (`*.test.ts`). Security tests too, named
  `*_security_test.ts` (`public-paths_security_test.ts`).
- A core PR that adds or changes an API route, a page block's planner
  (`packages/charts/src/page-queries.ts` and the services that call it), or an
  import in `src/http` runs every `src/http/*_security_test.ts` before it is
  sent. Run them one file at a time:
  `pnpm --dir apps/api exec vitest run src/http/<file>`. The light gate runs
  only the files it picks, and a count that fails first once hid the
  credential walk for a release.

## Rules here

- The public-paths list names what is public, never what is protected. Its
  test walks `app.routes`, so a route that is neither listed nor behind the
  credential check fails it.
- Every route checks its own credential, and ships with an authorization
  test: allowed and refused, for every role.
- Every data request asks Cerbos first and writes `audit_event`. A dataset
  the principal may not describe answers exactly like a missing one.
- anfra gets only the allowlisted ops and AQL, or through `runCompiled` the
  SQL it compiled itself for the same request, with the caller's cookies,
  `Origin` and token stripped, a timeout and a row cap.
- No route writes or deletes a definition (metric, term, report, policy,
  pipeline). They change in git.
- Credentials are stored as digests or public keys only, except the token
  issuer's signing key (encrypted under `AUTH_SECRET`) and session tokens
  (usable only with a cookie signed under `AUTH_SECRET`); see
  `docs/decisions/auth.md`. Backups exclude both tables' rows (`jwks`,
  `session`).
- The database is the authority on what is valid: a CHECK or unique
  constraint refuses a bad write, and the handler turns the constraint's
  name into a sentence.
- Internet requests only through the guarded fetcher; anfra, on the internal
  `query` network, only through `src/semantic/engine.ts`.
- The wire is snake_case; TypeScript reads it as it is.
- Logs: one JSON line per request, never headers, cookies, bodies or tokens.
- The api is stateless: sessions, rate-limit counters and caches that
  matter live in Postgres.
- Ops adapters live in `src/ops/` over `src/services/ops-*`. They authenticate
  for the API audience, decide through Cerbos and refuse on audit failure.
  Ops never reaches MCP. All queues require a person; bearers need ops:write.
  SQL/plans need current dataset query permission at enqueue and every poll.
- SQL evidence has a database byte bound and 30-day read expiry. Keep literals
  out of logs and audit; audit error holds a category, never dependency text.
  Reports trust the runner's scalar redaction. Use separate ops pools.
- Fixed monitoring reads use the guarded fetcher's closed observation client,
  never caller PromQL or a URL. Public /health exposes API version/SHA and
  database/cached anfra booleans, never engine version or failure text.

Almost everything here is a sensitive path (auth, access, the anfra proxy,
MCP, the guarded fetcher, database roles). A change gets the security
review in `docs/security/agents.md`, rule 3.

## Speed

Make a read fast from the ground up, in the order of
`docs/standards/performance.md`: storage, then fewer queries, then parallel,
then filters, and caching only after those. In this package that means:

- A query costs far more here than its scan. On the public demo on 1 December
  2026 (anfra 0.24.0, anonymous, one reading each, from anfra's own timings in
  the `/api/v1/query` answer and curl's total), a freshness probe took 0.53 s
  and a folded query of six window measures 0.72 s: 139 and 226 ms of anfra
  compile, 4 and 35 ms in DuckDB, and about 200 to 300 ms in this package
  (Cerbos, audit rows, masking, the result store and the first page).
- Fold reads of one dataset into one query (each measure filtered to its
  window) and prove the folded answer equals the per-window answers on the
  pinned anfra, sums, counts, ratios and a split included, as
  `services/goals-fold.test.ts` does. Datasets with row rules keep one query
  per window: the row-plan verifier proves only a plain filtered select.
- Start independent queries together and wait for all of them to settle,
  failures included, before answering (`Promise.allSettled`, then throw the
  first error). The demo visitor's queries run on admission lanes
  (`anonymousLanes` in `http/anonymous-limits.ts`); a new caller of it needs a
  security review.
- Give a split query a filter on the span of its windows, so it groups only
  members with rows and stays under the row cap. A Goals read without a split
  has no filter of its own and scans the whole fact on DuckDB, because its
  freshness probe needs every row.
- State the per-read and per-batch query bounds in `MAX_GOAL_QUERIES`'s
  comment and the threat model, and test them, when a change moves them.

## Check

```bash
pnpm --filter @metrics-book/api test        # vitest, against real Postgres
pnpm --filter @metrics-book/api typecheck
mb check                                    # format, lint, types, tests
```

Tests start a per-checkout `pgvector/pgvector:pg18` container with
`stack/postgres/init/` mounted, so they run against the real roles.
`DATABASE_URL` overrides it. Never a mocked database. The guarded fetcher's
security test needs `openssl` on `PATH` to make its throwaway certificate.

The test stack (`test/compose.yml`) is shared within the checkout: this
suite, the CLI suite's harnesses and the report-preview fixtures use it at
the same time. `startDatabase()` starts and migrates it once under a file
lock, and nothing that uses it stops it. Each vitest worker clones its own
database from a template named after the migrations; teardown drops only that
run's databases. `--maxWorkers` sets the workers (8 by default) and the Cerbos
replicas. A file that restarts Postgres or Cerbos uses a server of its own
(`useOwnServer`). `mb check` stops the stack when its run ends, if that run
started it and no other `mb check` of this checkout is still running. A running
stack is reused as it is, so after changing `test/compose.yml` stop it before
the next run. To stop it by hand, which ends every run in this checkout that
uses it:

```bash
pnpm --filter @metrics-book/api db:test:down
```

`src/brand/access-css_security_test.ts` needs Chromium, at the revision this
package's `@playwright/test` pins. Nothing installs it for you, so run this once
on each machine, adding `--with-deps` on Linux:

```bash
pnpm --filter @metrics-book/api exec playwright install chromium
```

Without it that file fails and the run exits 1, while vitest lists the file's
browser tests as skipped. `mb check --area` runs vitest over this whole package, so it
fails the same way, as `FAIL  vitest`.
