---
title: Changelog
description: What each release of Metrics Book changes, newest first, and what an existing project must do to upgrade.
---

Each release gets an entry here, newest first, with what it adds, what it changes and what an existing project must do to upgrade. Before a release is tagged, `release.py prepare` writes its entry from merged pull requests for review. The release workflow uses that reviewed entry for the GitHub release and what `mb upgrade` shows. Metrics Book follows [semantic versioning](https://semver.org): a change an existing project would fail is a major version, with an `mb upgrade` migration. The [design](https://github.com/enum-studio/metrics-book/blob/main/docs/specs/2026-10-25-open-data-stack.md) describes every phase in full, with the reasons behind each decision.

## Unreleased

Nothing yet.

## 0.1.1 (2026-12-07)

Project format 1. To upgrade: `mb upgrade 0.1.1`. Nothing in a project has to
change by hand.

### Security

- **The API refuses casts to array catalog types.** In 0.1.0 the plan wall
  refused a cast to `regclass`, `regrole` and the other `reg*` types and to
  `xml`, but not to their array types, such as `'{pg_class}'::_regclass`. A
  definition that casts to one could read catalog names on Postgres. It needed
  a definition merged through a reviewed pull request, so callers could not
  write it themselves. The wall now refuses the array types too.
- **`mb check` refuses model SQL that reads beyond its arguments.** A model
  field's or dataset dimension's raw `@sql` that calls a setting, session,
  catalog, file or sequence function, or casts to a `reg*` or `xml` type, is
  refused as `semantic.raw_sql_reads_beyond_arguments`, before it can run in
  the warehouse. The list is the API's plan wall list, so the two cannot
  drift. Read such a value in a dbt model instead.
  ([#116](https://github.com/enum-studio/metrics-book/pull/116))

### Pages

- **A trend can draw its own window.** `window: 13` with `grain: month`
  shows the 13 months ending with the page period's last day, whatever the
  filter bar holds, so a monthly trend under month to date no longer draws one
  point. A month trend now compares with the same months a year earlier
  whenever the page compares, and its comparison line and the Markdown
  export's heading say "Last year" or "Previous period". No metric number
  moves. ([#119](https://github.com/enum-studio/metrics-book/pull/119))

### Sign-in and brand

- **Sign-in looks like the app.** Pill buttons, the shared tokens and the
  project's fonts and radii, in light and dark, with a picture of a person's
  agent answering beside a rising chart from 1024 pixels wide. The page no
  longer shows CLI commands.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120),
  [#121](https://github.com/enum-studio/metrics-book/pull/121))
- **`mb brand theme` makes one coherent theme for light and dark** from one or
  two brand colours, with Material 3 tonal palettes placed in OKLCH. Every
  brand gets the same contrast, and a colour that fails is refused with the
  nearest one at the same hue that passes. `mb help brand` explains it.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

### For a project's agent

- **`mb help preview`** and a new section of the project's `AGENTS.md` block
  tell an agent to run the stack and check every screen it changed in a
  browser, at four widths in light and dark, before calling it done.
  `mb upgrade` writes `.claude/launch.json` for Claude Code.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

## 0.1.0 (2026-12-06)

The first release. Project format 1.

Install the CLI with `uv tool install metrics-book`, then run `mb init <name>`
to make a project pinned to core 0.1.0. The [quickstart](/docs/quickstart/)
runs the whole stack on your machine with the e-commerce template. The core
images are `ghcr.io/enum-studio/metrics-book-api:0.1.0` and
`ghcr.io/enum-studio/metrics-book-jobs:0.1.0`, for amd64 and arm64, with SBOM
and provenance attestations. The release workflow signs them with cosign;
[verify a released core image](/docs/deploy/#verify-a-released-core-image)
shows the command.

### What 0.1.0 includes

- **The data path.** dlt pipelines load your sources, dbt transforms them, and
  the marts land in DuckDB, or in Postgres if you choose it.
- **Governed metrics.** anfra holds the metric definitions in your project's
  git repository. Every data request is decided by Cerbos before it reaches
  anfra and is written to an audit log, whether it comes from the web app, the
  CLI, MCP or a service account.
- **One API with an MCP connector.** Claude, or any MCP client, searches the
  catalog and queries governed metrics. The `mb` CLI reads the same catalog
  and data remotely with a person's device login or a service account.
- **People access and team curation.** Admins assign roles and curate teams in
  the People screen or with `mb access` and `mb curation`. Every change is
  audited.
- **Column policy tags and masking.** A project declares its own tags in
  `access/policy_tags.yml`. Tagged columns are masked at every exit unless
  Cerbos lets the reader unmask the tag.
- **Pages.** Project-defined pages, entity views, reusable blocks, records and
  actions, previews, presentation mode, and exports to PDF, PowerPoint and
  Markdown. Notifications reach people by email and Slack.
- **Syncs.** Send a published mart to another tool under the same access
  decisions and audit, with tagged columns masked unless the sync unmasks them.
- **Fast pages.** A report page reads its data in one planned request, top of
  the page first. A governed query compiles once, and a repeated query is
  answered from memory, still decided by Cerbos, audited and masked for its
  reader.
- **Guides for readers.** The docs explain the app to the people who use it:
  [finding your way](/docs/use/find-your-way/), dashboards, metrics, goals,
  budgets, alerts, hidden values and asking your agent.
- **Operating tools.** Monitoring and alerts, backups with a restore proof,
  `mb ops`, and read-only deployment checks with `mb verify-baseline` and
  `mb verify`.
- **The e-commerce template.** Sample data, models, metrics and pages,
  labelled as sample data everywhere they are copied and removable with
  `mb templates remove ecommerce`.
- **Built for agents.** Every command takes `--json`, a refusal carries a
  stable code and a suggestion that would pass, and a change across several
  files shows as a diff with `--dry-run`.

### Known limits

- BigQuery and Snowflake are [early access](/docs/deploy/warehouses/), not
  supported warehouses.
- The VM guide has end-to-end coverage on DuckDB and Postgres. The Dokploy,
  Coolify and Railway guides have not yet been run on live accounts.
- There is no Kubernetes chart.
- `mb build` does not verify image signatures. Run `cosign verify` yourself.
- anfra's compiler and query runner are closed binaries from Holistics. The
  stack reaches anfra through one module.

### From a project made before 0.1.0

Cerbos now starts again by itself after the Docker daemon restarts, on a host
reboot or a Docker update. Its image keeps the project's policies in
`/config/policies` in its own read-only root instead of a mount. A project made
from an unreleased core needs `mb upgrade` and `mb build`, then once `docker
compose up -d --force-recreate --renew-anon-volumes cerbos`, then `docker
compose up -d`. Without that one step, compose carries the old container's
`/policies` mount over and stops with `invalid reference format`. `mb dev up`
takes the step by itself and lists `containers/cerbos` under `changed`.
