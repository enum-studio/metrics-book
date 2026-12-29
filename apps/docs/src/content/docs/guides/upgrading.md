---
title: Upgrading versions
description: Upgrade the core pin and managed files while preserving project definitions.
---

Your project's `stack.yml` pins its core version. The core and project have separate git histories, so an upgrade changes the pin and generated files rather than merging the core into your repository.

```yaml
format: 8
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

## Moving to DuckDB 2

Format 8 loads, builds and serves with DuckDB 2.0.1. Your marts are not rebuilt for it: the first load and build after the upgrade go on with the files you have.

**Copy the warehouse before you deploy.** After the first load or build, the version before can't open its files any more. The nightly backups hold the app database only. With `jobs` and `anfra` stopped, a person copies the volumes `build`, `marts` and `anfra_config`, and keeps owners and modes. The copy holds your raw data, so store it as safely as the server, and delete it when you're sure.

**Check what `mb upgrade` lists.** The step from format 7 to 8 changes no file but `stack.yml`. `details.migrated` holds `places_to_check`: the file, the line and the reason for each place it found that DuckDB 2 may read in another way. It looks in the SQL files under `transform/`, in the SQL of model fields and in the Python files under `pipelines/`. It goes by words, so it can name a place that is fine. It reads no SQL in YAML, such as a test's expression, and none inside a Python text, so look there yourself. `files_unreadable` holds the files it could not read, such as one that is not UTF-8.

**Check your models.** These answer differently now:

| In your SQL | Before | Now |
|---|---|---|
| `a // b`, `a % b`, `divide(a, b)` and `mod(a, b)` where `b` is 0 | Null | The query stops. Write `nullif(b, 0)`. An interval divided by 0 stops too. For doubles, `%` and `mod` still give `nan` |
| `ln(x)`, `log(x)`, `log2(x)`, `log10(x)`, `sqrt(x)`, `acos(x)`, `asin(x)`, `atanh(x)`, `gamma(x)`, `lgamma(x)` and `cot(x)` where `x` is out of range | The query stopped, or null inside `try()` | `-inf`, `inf` or `nan`, also inside `try()`. Write `ln(nullif(x, 0))`, or a `case` for the range |
| `text ~ 'pattern'` | True when the pattern matches the whole text | True when it matches a part. Write `^(?:` and `)$` around it for the whole |
| `x -> x + 1` in a list function | Allowed | Refused. Write `lambda x: x + 1` |

A model field with SQL of its own can't call a macro of yours whose name starts with `aws_`, `avro_`, `glue_`, `s3_`, `s3tables_`, `cloudformation_`, `quack_` or `sirius_`. DuckDB 2 has functions under those names that reach outside the warehouse. Give the macro another name.

A macro of yours that replaces one of the DuckDB adapter's needs the argument the adapter now calls it with. Without it the build stops with "takes no keyword argument". Add `table_options=none` to a `create_table_as` or `py_write_table` of your own, and `wrote_sentinel=false` to a `store_relation`. `duckdb__create_table_as` and `default__create_table_as` need it too.

**Check your pipelines.** These stop a load or lose its rows now:

- `fetch_arrow_table()` on a DuckDB connection. Use `to_arrow_table()`.
- `arrow()` and `fetch_record_batch()` on a DuckDB connection. Use `to_arrow_reader()`, which reads in batches as they did.
- `pl()` on a DuckDB connection. Use `connection.sql(...).pl()`.
- `fetchone()`, `fetchmany()`, `fetch_df_chunk()` and `execute()` on the result of `connection.sql(...)` or `connection.query(...)`. Use `connection.execute(...).fetchall()`. `mb upgrade` finds the call only where it follows directly, not on a result you gave a name.
- `connection.sql(...)` after a `connection.execute(...)` whose rows you haven't all fetched. One `fetchone()` leaves the result open, even when there is only one row. Use `fetchall()`, or ask the second query on `connection.cursor()`.
- Any query while a `to_arrow_reader()` on the same connection still has rows. Read it to its end first.
- A transaction you begin on a DuckDB connection that goes on after an error you caught. An error in `execute()`, such as a missing table, ends the transaction now. The next statement is refused, and **a commit saves nothing and raises nothing**. Roll back and start again, or ask such a question before the transaction begins. dlt's `begin_transaction()` works as before.
- Since 0.9.0: `dlt.current.pipeline().sql_client()` that reads a file, reaches a host or attaches a database. The load's own connection opens its load files and nothing else. Open a connection of your own for that.
- Since 0.9.0: a `sql_client()` that is still open when your source ends. Close it, or the load is refused with "Cannot change allowed_directories".

**Your own `duckdb` shell or notebook.** DuckDB 2.0.1 answers some left joins wrongly with one of its optimizer steps on. Everything the stack opens has that step off. In your own session, run this first:

```sql
set disabled_optimizers = 'statistics_propagation';
```

A model's run step now shows how many rows it built. Don't compare its memory, bytes and row counts inside the profile with runs from before: DuckDB 2 counts them in another way.

### Going back from DuckDB 2

If no load and no build has run since the upgrade, deploy the version before. If anfra then refuses to start, [the operator's notes](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/serving-state.md) say which setting to take out.

After a load or a build, a person stops `jobs` and `anfra`, puts the copied volumes back, and deploys the version before. Loads since the copy run again from your sources.

Without a copy, the version before can only start with an empty warehouse and load everything again. Rows that no source still holds are lost.

## Upgrading to format 7

Format 7 writes a link to a metric as every other link, `[net sales](/catalog/metrics/orders/net_sales)`. The `[[net_sales]]` form goes. `mb upgrade` rewrites it in the descriptions under `semantic/`, in the text of `terms/`, and in each `text` and `hint` of `pages/` and `blocks/`.

- The words are the metric's short name, else its label, else its key in words. Read them in their sentence, and write words that fit it better where you like.
- Nothing else in a file changes, and code keeps its brackets. A template copy you had not edited still counts as unedited.
- `details.migrated` lists `links_rewritten` with each file, and `links_left` with each link it could not move, the reason and the link to write. That is a key no metric has, a link inside another link, or a file that cannot be read.

After the upgrade `mb check` refuses `[[net_sales]]` and suggests the link to write. For a key that is a term's, it suggests the term's link. It checks links in the descriptions of fields, models and datasets and in terms too, which it did not before.

A metric that gets a new name leaves the old words in the links to it. **Use instead** and **When it moves** show the current name on the metric's page.

If you read descriptions from the API or MCP yourself, expect Markdown links in place of `[[key]]`. A link to a metric the reader may not see comes as "another metric", without its words or its address.

## Upgrading to format 6

Format 6 gives a metric's description eleven sections, each with one job. [Metrics](/docs/concepts/metrics/) lists them. `mb upgrade` moves your text into them by rule, for every metric under `semantic/`.

| What you wrote | Where it goes |
|---|---|
| **When to use** | The question to **Question**, each sentence that links a metric to **Use instead**, any other list item to **Watch out** |
| **Decisions** and **Why it matters** | **Decision** |
| **Caveats** and **Not for** | **Watch out** |
| **Not the same as** | **Use instead**, on the metric's own line. A sentence that links no metric goes to **Watch out** |
| **When it moves** and **Moves with** | **When it moves** |

No written text is lost. Other sections, your own among them, keep their text. One of yours that has the name of a new section joins it. A project that sets `documentation.metric` in `conventions.yml` gets the new names there. A template copy you had not edited still counts as unedited.

After the upgrade, read the moved texts. `details.migrated` names each file and metric under `descriptions_moved`, and its `notice` says what to do: write **Question** as one question, cut what **Use instead** or **Watch out** now says twice, and name what is not counted in **Left out**. `mb check` warns of the moved words that read worst: a **Question** that opens with "Use it to", "Not for" in **Use instead** or **Watch out**, and a **Formula** that links a metric of another dataset its AQL does not name.

Terms, reports and dataset fields keep their own sections.

**Short name** is now one of the core's sections. If your `conventions.yml` declared a section of your own with that name, its text becomes the name pages show for the metric, and `mb check` refuses one that is not a plain name of at most 30 characters. Give a longer note another section name.

If you read the API or MCP yourself, change these field names:

| Where | Before | Now |
|---|---|---|
| A metric | `when_to_use` | `question`, and `use_instead`, a list of `metric`, `dataset`, `label` and `reason` |
| A metric in `search` and `get_dataset` | `not_the_same_as` | `use_instead`, one line of text. Terms keep `not_the_same_as` |
| `mb metric mine` and its API answer, in `documentation` | `caveats` | `watch_out` |

## Upgrading to format 5

Format 5 makes DuckDB serve every project. It removes the Postgres warehouse, serving from BigQuery or Snowflake, and the Railway target.

### A project on Postgres

**Export first. Rows that no source still holds are lost unless you export them before the upgrade.** The next chain loads from the sources and builds every mart again. Nothing is copied out of the old warehouse database.

`mb upgrade` sets `warehouse.type: duckdb` with no settings. It lists for your agent:

- `materializations_left`: a mart whose materialization the DuckLake cannot hold.
- `sql_left`: a function, operator, type or Jinja branch in a model's SQL that only Postgres has, a Jinja `if` or `{{ ... }}` that names `postgres` among them. It reads the SQL as text, so `mb check` has the last word.

A deployment that sets `MB_DELIVERY_ROLES=sync_postgres` does not start. With `sops` or `env`, a person runs `mb secrets provision --enable-delivery` again, which writes `sync`. With Infisical, whose delivery setup is manual, a person sets it to `sync` by hand and takes `WAREHOUSE_EXPORT_READER_PASSWORD` out of the Compose override before deleting its line from the host file.

### A project on BigQuery or Snowflake

**A Snowflake project stays on the version it runs**, or sets `warehouse.type: duckdb`. Snowflake is planned as a place to build, and `mb check` refuses it with `warehouse.build_not_ready`.

A BigQuery project can upgrade. BigQuery now only builds: read [Build in BigQuery](/docs/guides/cloud-warehouse/) first.

- The first run builds and copies every mart. An incremental mart keeps only the rows that its sources still hold, so export any other rows first.
- The core refuses a dataset that it did not make, with `publish_foreign_marts`. The raw, staging and intermediate datasets of the old version are such datasets. Export the rows that no source still holds, then a person deletes those datasets, or gives the stack a new Google Cloud project.

`mb upgrade` keeps the type and removes the settings that only serving read: `reader_service_account`, `extra_outbound_hosts`, `reader_user` and `reader_role`. A person later deletes the old `marts`, `serving` and `marts__*` datasets or schemas and the reader's service account or user. Until then that account still works for whoever holds its key.

### Every project

**A person removes the secret names this version no longer has.** When to do it depends on the project's secrets provider. `mb upgrade` reads names only, never a value, and removes none itself.

- With `sops`, remove them before the build: `mb check` and `mb build` refuse a stored name the version does not know, and anfra does not start with one. `secrets_left` lists each name with its container and the exact command. A notice names each secrets file it could not read. Run each command, then commit the changed files with the upgrade:

  ```bash
  mb secrets remove WAREHOUSE_DATABASE_URL --container jobs
  ```

  The commit before the upgrade still holds the old encrypted files. That is your copy for going back.
- With Infisical, remove them just before you deploy the new version, and not sooner: the version you run needs them if it restarts. Copy their values somewhere safe, then delete them from the folders `/jobs`, `/serve_init` and `/anfra`. The new version does not start with one left in `/serve_init` or `/anfra`. One left in `/jobs` stops nothing, so then run the new version's `mb secrets check`: it names any that is left, in `/jobs` too.
- With `env`, remove them when you deploy. First run the new version's `mb secrets provision` with the same options you used before: the `--host-env` and `--compose-override` paths, `--postgres-host` if your Postgres has another name, and `--enable-delivery` if you use it. It writes the override without the old names. On Dokploy, copy that override to its File Mount before you go on. Then delete their lines from the host file. In the other order Compose refuses to start, because the old override still asks for them. In the host file each name starts with its container, as in `JOBS_WAREHOUSE_DATABASE_URL`, `SERVE_INIT_WAREHOUSE_READER_DATABASE_URL` and `ANFRA_PGPASSWORD`. If you set the variables on a platform and use no override, delete them there.

| Container | Names |
|---|---|
| `jobs` | `BENCHMARK_WAREHOUSE_DATABASE_URL`, `WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON`, `WAREHOUSE_DATABASE_URL`, `WAREHOUSE_DIAGNOSTICS_DATABASE_URL`, `WAREHOUSE_EXPORT_READER_DATABASE_URL`, `WAREHOUSE_PUBLISHER_DATABASE_URL`, `WAREHOUSE_READER_DATABASE_URL`, `WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY` |
| `serve_init` | `WAREHOUSE_READER_DATABASE_URL` |
| `anfra` | `PGPASSWORD`, `WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON`, `WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY` |

**After the new version serves, a person drops the old warehouse databases.** Every deployment's Postgres has them, on DuckDB too. They keep their data, their login roles and those roles' passwords. Postgres refuses each of those logins, so nothing breaks while they are there. Going back to the version before needs them, so drop them when you are sure:

```bash
docker compose exec -T postgres psql --username=postgres --set=ON_ERROR_STOP=1 <<'SQL'
drop database if exists warehouse;
drop database if exists warehouse_benchmark;
drop role if exists warehouse_publisher;
drop role if exists warehouse_publication;
drop role if exists warehouse_reader;
drop role if exists warehouse_diagnostics;
drop role if exists benchmark_owner;
drop role if exists warehouse;
SQL
```

Leave the role `warehouse_export_reader`. A migration needs its name, and Postgres takes its login and password away at the next start.

Then delete these lines from the host's environment file: `WAREHOUSE_PASSWORD`, `WAREHOUSE_PUBLISHER_PASSWORD`, `WAREHOUSE_READER_PASSWORD`, `WAREHOUSE_DIAGNOSTICS_PASSWORD`, `BENCHMARK_OWNER_PASSWORD` and `WAREHOUSE_EXPORT_READER_PASSWORD`.

Also:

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
