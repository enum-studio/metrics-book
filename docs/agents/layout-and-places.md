# Layout and where things go

Moved from the root `AGENTS.md`. Read it before you decide where a new command, check, job, warehouse, route, table, test or decision goes.

## Layout

```
apps/api/            Hono: auth, MCP, /api/v1, the anfra proxy, ops
apps/web/            React SPA
apps/docs/           Starlight docs, served at /docs
apps/site/           metricsbook.io's landing page; its build is the whole site
packages/tokens/     the look shared with Power BI Metrics Book, on npm as @enum-studio/tokens
packages/client/     the typed /api/v1 client the SPA uses, on npm as @metrics-book/client
packages/app/        the token check and the page's calls for an app with its own backend, @metrics-book/app
apps/cli/            mb (Python): commands, project format, init, build, upgrade, verify
stack/compose.yml    the containers, networks and volumes
stack/runner/        mbr (Python): jobs, warehouses/, catalog, lineage
stack/monitoring/    scrape config, alert rules, Gatus, installed host unit
stack/testkit/       the shared test setup layer: projects, built projects, cache
templates/ecommerce/ the template library, bundled into the CLI
apps/cli/src/metrics_book/assets/skills/  our own skills, bundled into the CLI
skills.lock.yml      pins third-party skills
examples/ecommerce/  a complete project, for the end-to-end test
examples/app-starter/  a small app with its own backend, which mb apps new copies
docs/                specs, decisions, standards, security, design
```

The stack is built in phases (spec, Delivery order). A folder that does
not exist yet belongs to a later phase.

## Where things go

- A command: one module in `apps/cli/src/metrics_book/commands/`.
- A release: `apps/cli/scripts/release.py`; local proof: `release_dry_run.py`,
  build only (`--heavy` adds the full suites).
- Deployment checks: `mb verify-baseline` before merge, `mb verify` after deploy.
- Host setup: a person runs `mb secrets provision`, `mb host-metrics` and
  `mb sizing apply`.
- A check `mb check` runs: `apps/cli/src/metrics_book/checks/`, registered
  with the area it covers.
- A job: `stack/runner/src/metrics_book_runner/jobs/<name>.py`.
- A warehouse: one module in `stack/runner/src/metrics_book_runner/warehouses/`.
- A route or MCP tool: a thin adapter in `apps/api` over
  `apps/api/src/services/`.
- A table of the app database: Drizzle in `apps/api`, which owns every
  migration.
- A test: beside the code. A security test too, named `*_security_test.*`
  (`git ls-files '*_security_test.*'` lists them).
  A test gets projects, images, wheels, Postgres, Cerbos and anfra from `stack/testkit` (TypeScript: `apps/api/test`); `stack/testkit/tests/test_setup_guard.py` refuses anything else unless `docs/build/test-cuts.md` lists it with a reason.
- A decision about one part: `docs/decisions/<part>.md`.
