# Show dbt tests and their results on models and columns

Approved by Martin, 28 November 2026. A reader of a model should see which tests guard it and each column, whether they passed in the build being served, and since when a test has been failing. Agents get the same answer from the API and `mb`.

**Worked example.** `fct_orders` has 18 tests. The 14:00 build failed `relationships` from `customer_id` to `dim_customers` with 37 failing rows, so publish stopped and the marts still serve the 13:00 build, where every test passed. The model header says "1 failing in the latest build · served build passed". The Tests tab shows the failing test under `customer_id`, red in the last two runs of its history. A person with data access also sees "37 failing rows" and dbt's message. A reader with catalog access only sees that it failed.

## What exists

- `dbt build` already runs every test (`stack/runner/src/metrics_book_runner/jobs/transform.py:52`). The ecommerce template declares about 320: 184 `not_null`, 86 `unique`, 31 `accepted_values`, 14 `relationships` and 11 from `dbt_utils`.
- `record_models` writes one `dbt_model` step per model and skips every other result (`transform.py:133`), so test results are thrown away after each run.
- `manifest.json` and `run_results.json` are kept only in the worker's private artifact bundle, which the API never reads (`docs/security/threat_model.md`).
- The catalog sync reads test nodes only to infer a column's profile role (`stack/runner/src/metrics_book_runner/catalog/dbt.py`, `_tested_profile_roles`).
- The model page has the tabs Documentation, Columns, SQL, Preview and Lineage (`apps/web/src/url-state.ts:45`). Columns lists type, description and profile figures (`apps/web/src/catalog/models/columns.tsx`).

## Decisions

1. **Definitions ride on the catalog sync.** A new `catalog_dbt_test` table holds one row per test attached to a model: dbt `unique_id`, model node, column (null for a model-level test), test name and namespace, severity and kind (generic or singular). It is replaced in the same transaction as `catalog_node`. Add `test_metadata`, `attached_node` and `column_name` to the manifest fields the sync compares, so a change to tests alone is not skipped as unchanged.
2. **Results get their own table with retention, not `run_step`.** About 320 tests a run times hourly builds is about 7,700 rows a day. `run_step` keeps dbt steps forever, and run reports list steps. So `dbt_test_result` holds one row per test per build: run, test, dbt status (`pass`, `warn`, `fail`, `error`, `skipped`), failure count, dbt's message for a `fail` or `warn` in its fixed `Got N results` form (null otherwise, since an error can quote a value), and execution time. Bench runs record none. It is kept for 90 days. The latest result of every test is never deleted. The database refuses unknown statuses and negative counts.
3. **The runner reads only `run_results.json`.** `record_tests` sits beside `record_models` in `transform.py`. It never queries failing rows. `store_failures` stays out: reading those tables is a data request and would have to go through Cerbos and anfra.
4. **Two levels of access.** Anyone who can see the model in the catalog sees its tests, severities and pass, warn, fail or error status, as dbt Explorer does. Failure counts, dbt's message and `accepted_values` lists can reveal data, so they need the same access as the model profile and preview: `describe` and `query` on every contributing dataset (ancestors included), no row rules, no hidden or PII flag. The catalog sync publishes that dataset scope for every tested model, not only for models with a configured preview; previews stay opt-in. A model whose scope cannot be determined, such as one with a hidden ancestor, answers with status only, and the answer says why. dbt's id for a test holds its arguments, so below that level the id is opaque. That read is audited. Everyone else sees the status without the count.
5. **Latest build and served build are shown apart.** A failing `error` test stops publish while a `warn` does not (`docs/decisions/runner.md`), so the latest build can disagree with what readers are querying. Both are shown, each with its run link and time in UTC.

## Surfaces

- **API:** `GET /api/v1/catalog/models/{name}/tests?history=10` is a thin route over `apps/api/src/services/model-tests.ts`. It returns the latest and served build, then the tests grouped as model-level first and then by column. Each test carries its latest result, its result in the served build, and a history strip of up to 10 results. It has an authorization test and a `*_security_test` for both access levels.
- **CLI:** `mb model tests <name> [--failing] [--json]`, with every count and status in the JSON.
- **Web:**
  - A header badge on the model page: "41 passing · 2 warn · 1 failing in the latest build", plus "served build passed" when the two differ.
  - A Tests tab between Columns and SQL in `MODEL_VIEWS`, grouped by column like Dagster's asset checks. Each row shows the test, its severity and status, the failure count when allowed, a history strip and the run time from `utcDateTime`. Below 1024px each row becomes a card.
  - Chips such as `unique ✓` and `not_null ✗` under each column's name in Columns, fed by the same query. They take no column of their own, so the description keeps its width.
- **MCP:** later. MCP has no model tools today.

## Left out of the first version

Source tests on raw tables, unit tests, singular tests that span several models, status dots in the model tree, alerts on a failing test, reading `store_failures`, and a workspace page of every failing test. `mb check` warning when a project sets `store_failures`, whose audit tables `warehouse_drops.yml` does not cover, is a separate change.

## Size and order

About five days in one phase branch:

1. Migration, runner capture and catalog sync, with a runner test on a real `run_results.json` from the example project (1 day).
2. Service, route and security tests (2 days).
3. CLI (half a day).
4. Web (1.5 days).
5. End-to-end on `duckdb` and `postgres`, since results come from warehouse builds (half a day).

Security review covers the access split, the redaction of dbt's message, and retention.

## Addendum: a test folds out to its details

Added 8 December 2026. A row that shows only a test's name, severity and status tells a reader nothing about what is checked. Each row now folds out to what the test checks.

- **Description.** `catalog_dbt_test.description` holds the test's yml `description`, or a singular test's leading `{# ... #}` comment, redacted and cut to 2000 characters. A yml description is documentation, like the test's name, so everyone who sees the test sees it. The comment is part of the test's SQL: with `publish_model_sql` off (and outside the public demo) the runner drops it, and the test has no description (Martin, 9 December 2026).
- **What it checks.** The screen writes one sentence from the fields the answer already holds: the test type, the column, a `relationships` target and, when shown, the `accepted_values` list.
- **SQL.** `catalog_dbt_test_sql` holds a test's SQL as `catalog_model_sql` holds a model's, under the same `stack.yml` settings, outside backups. In a private project a test is published only when its SQL passes the model SQL proof: literal SQL with only manifest-bound `ref()` and `source()`, reading only declared relations. A singular test's leading comment is left out of that proof; a `config()` call is not. In practice that is a singular test. Compiled SQL also needs `meta.publish_compiled_sql` on the test. The publication's datasets are the scopes of the tested model and of every node the test depends on. The API serves it as the model SQL route does: a signed-in person outside MCP, every required dataset describable with no row rules, the current catalog at the deployed commit. A published SQL whose words name a hidden, restricted, PII or lineage-flagged column, a PII model, or a column whose tag is masked for the reader stays back, as a test's arguments do; the raw columns of its sources count too. The answer's field is `code`, with `raw_code` and `compiled_code`.
- **Failures.** The fold-out shows the latest result's failing row count and dbt's message at the full level, and says why they are held back otherwise. Failing rows themselves stay out, as decision 3 says.
- **CLI.** `mb model tests` prints each description under its test, and `--sql` prints the published SQL. MCP still has no model tools.
