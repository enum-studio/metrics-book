---
title: Upgrading versions
description: Upgrade the core pin and managed files while preserving project definitions.
---

Your project's `stack.yml` pins its core version. The core and project have separate git histories, so an upgrade changes the pin and generated files rather than merging the core into your repository.

```yaml
format: 5
core: <version>
```

`format` versions the project interface: configuration, schemas, folder layout and definition conventions. `core` names the software version. A change that makes an existing valid project fail requires a major core version and a format migration.

## What you own

Your pipelines, transforms, semantic definitions, terms and access policies stay in your repository. The CLI owns files under `.metrics_book/` and the managed block of `AGENTS.md`, between `<!-- metrics-book:begin -->` and `<!-- metrics-book:end -->`. Keep your additions outside that block.

## Upgrade the project

Install the CLI at the target core version first, for example `uv tool install metrics-book==0.1.0`, or build it from a core checkout at that version. Start from a clean project git tree.

```bash
mb upgrade 0.1.0 --dry-run --json
mb upgrade 0.1.0 --json
```

Use your target version in both commands. Read `details.changelog`, `details.migrations` and `details.kept` in the dry-run result before applying it. The dry run shows the diff and changelog without changing files or running checks. The upgrade applies shipped format migrations, refreshes managed files and runs `mb check --all`. Edited agent configs are kept and listed in `details.kept`.

The migration from format 1 to 2 makes the design kit's file checks and two palette rules refuse: `input` at 3:1 on `surface`, and in dark mode `page`, `surface` and `surface-raised` growing lighter. `ink` at 7:1 stays a warning. A report, block or page that is not UTF-8 refuses too, as `kit.file.encoding`, because the kit cannot read it. The migration moves your own palette's `input` to the nearest passing colour, rewrites a font size or space literal that is exactly a type or space token to that token, counting `rem` and `em` at 16 px as `mb check` does, and writes the palette, look and kit blocks into every report, as `mb fmt` does. A radius, shadow or face literal stays, and so does a literal with no exact match. `details.migrated` lists, by `from_format`: `colours_moved` with the old and new value and the measured ratio, `colours_left` for an `input` with no passing colour at its hue, `orderings_left` for every dark ordering it left for you, `literals_rewritten` with each file and line, `kit_refusals_left` for every kit finding that still refuses (a literal, a misused role or a composition), and `files_unreadable` for every file that is not UTF-8, which it leaves as it is: save it as UTF-8.

The migration from format 2 to 3 gives each model one name: `mb check` refuses a model whose `alias:` is not its name (`models.one_name`). An alias let the warehouse, AML and every query use one name while the catalog, lineage and `mb check` used another. The migration renames each of your own aliased models to its alias: `<name>.sql` moves to `<alias>.sql`, the `alias:` line goes, and every whole-word mention of the old name in `transform/`, `conventions.yml` and the template lock's `fill:` edits becomes the new one, so every `ref()`, unit test and staging adapter follows. Every relation in the warehouse keeps its name. `details.migrated` lists `models_renamed`, `aliases_left` for an alias it did not apply (one set in a model's SQL or `dbt_project.yml`, one that is not a plain name, is over 51 characters or is another model's name), each with a suggestion, and `templates_to_install`. For each template listed there, run `mb templates install <id>`: it replaces every copy you have not edited with the template's renamed model.

The migration from format 3 to 4 moves your marts into DuckLake. It rewrites a mart's materialization, which format 3 wrote as `external` on `duckdb` and `table` elsewhere, to `materialized: table`, deletes the zstd `options` line, renames `partition_by` to `partitioned_by`, and replaces `transform/macros/generate_schema_name.sql` when it is still the format 3 text. A template copy you had not edited stays unedited in `templates.lock.yml`. `details.migrated` lists `materializations_left` for a mart whose materialization it does not know and `schema_macro` when you edited the macro, each with a suggestion. The first run after the upgrade rebuilds every mart, and no rollback reaches a run published before it.

## Upgrading to format 5

Format 5 makes DuckDB serve every project. It removes the Postgres warehouse, serving from BigQuery or Snowflake, and the Railway target.

### A project on Postgres

**Export first. Rows that no source still holds are lost unless you export them before the upgrade.** The next chain loads from the sources and builds every mart again. Nothing is copied out of the old warehouse database.

`mb upgrade` sets `warehouse.type: duckdb` with no settings. It lists for your agent:

- `materializations_left`: a mart whose materialization the DuckLake cannot hold.
- `sql_left`: a function, operator, type or Jinja branch in a model's SQL that only Postgres has. It reads the SQL as text, so `mb check` has the last word.

After the new version serves, a person drops the old `warehouse` and `warehouse_benchmark` databases, their roles and their secrets. The upgrade leaves them in place.

A deployment that sets `MB_DELIVERY_ROLES=sync_postgres` does not start. A person runs `mb secrets provision --enable-delivery` again, which writes `sync`.

### A project on BigQuery or Snowflake

**Stay on the version you run**, or set `warehouse.type: duckdb`. This version refuses both types with `warehouse.build_not_ready`.

`mb upgrade` keeps the type and removes the settings that only serving read: `reader_service_account`, `extra_outbound_hosts`, `reader_user` and `reader_role`. A person later deletes the old `marts`, `serving` and `marts__*` datasets or schemas, the reader's secret and its service account or user.

### Every project

- `mb upgrade` deletes `compose.warehouse_gateway.yml` and the gateway's script. Take that file out of `COMPOSE_FILE` and out of any `-f` list in your deploy command.
- A project that deployed to Railway moves to [a VM](/docs/deploy/vm/) or [Dokploy or Coolify](/docs/deploy/dokploy-coolify/). There is no Railway build target.

## Files you edited

`details.kept` lists generated agent configs or ignore files whose current bytes differ from the managed lock.
An older project without `.metrics_book/managed.lock.yml` keeps these files too; it has no recorded hashes to prove they are unchanged.
To take the new version, run the target mb's `mb init /absolute/temporary/project --name PROJECT_NAME --json`.
Replace PROJECT_NAME with `name` from your project's `stack.yml`; generated agent configs include that name.
Copy the listed file from this separate temporary project into your project after reviewing its diff.
Merge any local changes you still need. Do not edit lock hashes to force replacement.

A failed check leaves the upgrade installed for you to fix. To undo it, use the result's top-level `undo` commands, which restore tracked files and remove only files the upgrade added.
Fix what `mb check --all` names, rerun it, then commit and open a pull request.

On the host, after the upgraded images are built, size the stack again with the new CLI, in the project's checkout, before you start it: `mb sizing apply --to /etc/metrics-book/acme.sizing.env --env-file /etc/metrics-book/acme.env --project-name acme_metrics --json` on a VM, or `--to ../files/mb.sizing.env` on Dokploy. A release may change the other services' limits, and so what is left for jobs, anfra and Postgres.

Remake a public demo on a fresh volume instead of upgrading it; follow the [demo runbook](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/public-demo.md).

## Release artifacts

The release workflow builds versioned api and jobs images for amd64 and arm64 with SBOM and provenance attestations. Tags publish the images, sign their manifests with cosign, publish the CLI wheel to PyPI and attach the wheel and versioned docs archive to a GitHub release. Manual workflow runs build without publishing.

See the [changelog](/docs/changelog/) for what each release changes and [CLI commands](/docs/reference/cli/commands/) for the current interface.
