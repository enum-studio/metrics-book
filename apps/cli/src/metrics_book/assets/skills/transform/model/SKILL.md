---
name: model
description: Use when adding or changing project dbt models, their documentation, contracts or tests.
---

# Build a model

Read the project's AGENTS.md, [modeling](.metrics_book/standards/modeling.md),
[SQL](.metrics_book/standards/sql.md) and [naming](.metrics_book/standards/naming.md).

1. Inspect existing models and terms. State the grain and business rule.
   Use the modeling decision tables to extend a mart or choose a new one.
   Packages describe topics, not source systems. Put logic as far upstream as
   possible; only high-level packages combine base packages' marts.
2. Use the dbt skills pinned by `skills.lock.yml`:
   `using-dbt-for-analytics-engineering` for dbt mechanics,
   `adding-dbt-unit-test` for tests, `maintaining-dbt-documentation` for docs,
   and `running-dbt-commands` for selected builds. Run `mb skills sync` if absent.
   The repository's standards win. Metrics belong in anfra, not MetricFlow.
3. Write a failing test for the rule before implementing it. Include edge
   cases that distinguish the new behavior from the old behavior.
4. Stage one source table at a time, keeping its rows and assigning business
   names and types. Use intermediate models for reusable steps within a topic.
   Give each mart one grain and a key that proves it. Use source references
   only in staging and model references elsewhere. Follow the layer's folder,
   naming, materialization and config rules in the SQL standard. Give each
   model a short, precise name within the pattern, with no abbreviation or
   cut-off suffix, and keep that one name: set no `alias:`.
5. Use the SQL standard's transformation documentation template for staging
   and intermediate models, and its mart documentation template for marts.
   Start with the grain. Describe business rules, coverage, exclusions and use
   without requiring the reader to open upstream models. Describe columns too.
6. Add enforced column contracts and unique and not-null key tests for marts.
   Test intermediate and mart logic with dbt unit tests; use the no-logic tag
   only for a model that just selects and renames. Keep money decimal and
   unrounded. Use SQL that both DuckDB and Postgres run.
7. On a large fact, keep only the columns a metric, dimension, test or row
   rule reads, and filter on bare columns, never a function of one. The
   [performance](.metrics_book/standards/performance.md) standard's Builds
   section says how to find a build's cost.

Use `mb check --all` to build and run the column rules. In a core checkout,
`mb check --e2e` builds the template and runs both warehouses. The pinned
`running-dbt-commands` skill covers selected dbt runs. Run `mb check` in the
project before completing. A change to closed-period numbers names affected
metrics in `expected_changes` for review. Definitions change in git.

Examples in a project with the ecommerce template installed:

- [Staging and its docs](../../../models/templates/ecommerce/base_packages/orders_base/staging/staging.yml)
- [Intermediate logic and unit tests](../../../models/templates/ecommerce/base_packages/orders_base/intermediate/intermediate.yml)
- [Mart docs, contracts and tests](../../../models/templates/ecommerce/base_packages/orders_base/marts/marts.yml)
