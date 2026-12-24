---
title: Operating the stack
description: Diagnose slow runs, memory, disk growth and search spend with recorded evidence, budgets and monitoring.
---

Start with `mb ops doctor --json` for health and `mb ops check --json` for budgets. The runner records each run's cause, Git SHA and steps. Steps carry timing, status, rows, memory measurements and redacted log tails where available. Query evidence comes from the audit log; embedding usage is recorded separately.

## Read the evidence

Select your deployment with `--url`, `MB_URL` or the saved active origin. These commands use the authenticated API and require Cerbos ops/read permission. Ops is absent from MCP.

```sh
mb ops doctor --json
mb ops check --json
mb ops top --since 24h --sort wall --json
mb ops usage --since 7d --json
mb ops queries --since 24h --slow --json
```

| Command | What to inspect |
| --- | --- |
| `mb ops top --since 24h --sort wall --json` | Ranked steps, queries and embedding work. Use `--sort cpu` or `--sort memory` for those measurements. |
| `mb ops run RUN_ID --json` | Resources and models, their 7-day median, change and repository path. Replace RUN_ID with an observed run UUID. |
| `mb ops diff FULL_DEPLOY_SHA --json` | Changes against the previous successful deployment. Supply the full Git SHA. |
| `mb ops queries --since 24h --slow --json` | Sample counts, p50, p95, caller categories and authorized compiled SQL evidence. |
| `mb ops usage --since 7d --json` | Container CPU and memory, disk projections and query series. Windows are 24h, 7d or 31d. |
| `mb ops audit --json` | An audit page for an admin person. Service accounts are refused. |

Top and query windows accept 1h through 720h. Compiled SQL and plans require current query permission for the dataset on every inspection. Hidden evidence looks missing. A quiet query window reports `no_evidence` with a null value; that passes a budget check without claiming measured latency. Missing required evidence and stale or failed transforms fail the check. Doctor and check exit 1 when a check fails.

Top aggregates work without run IDs. Use the run UUID recorded for the incident; ask for it if it is absent. The run report does not expose row counts, so report missing volume evidence when comparing performance.

## Follow the symptom

- **A run got slower:** rank wall time, inspect the run and compare its SHA. Check data-volume changes where evidence exists. Follow the returned source or model path to find the cause. For slow serving queries, inspect latency sample counts before drawing a conclusion.
- **Memory is high:** rank step memory, then compare container series in usage. A child's peak RSS is different from container memory or warehouse buffer memory. Unknown measurements stay unknown. Check joins, source batches and materialization before increasing resources.
- **The disk is filling:** inspect usage growth and days until full. Ask a person for a disk job when you need a fresh warehouse, app-database and image breakdown. Do not delete volumes, images or backups just because they are large. Warehouse drops require the exact reviewed list in `warehouse_drops.yml`; template labels alone authorize no deletion.
- **Search is expensive:** inspect embedding work in top and the monthly spend check. Top groups integer micro-dollar cost and request counts by provider and model. It exposes neither tokens nor query/document purpose. Correlating catalog runs with spend can suggest repeated document embedding, but does not prove the cause. A rolling 720h window is not a calendar month. Do not trigger paid re-embedding to investigate spend.

Propose the smallest file change and a check that proves its effect. Keep the evidence window and data volume comparable. Definitions and deployments change through reviewed git changes. Production agents remain read-only.

## Queue work and inspect the result

Every queued job requires a person with Cerbos permission. CLI bearer writes additionally need explicit device approval through `mb login --scopes ops:write --json`. This separate grant lasts at most one hour without refresh. A read login or service account cannot queue even disk or explain. The grant does not authorize access or team curation changes.

| Person-run command | Bounds and purpose |
| --- | --- |
| `mb ops explain model:MODEL_UNIQUE_ID --json` | A catalog model's plan. Replace the ID with the observed model unique ID. |
| `mb ops explain query:AUDIT_UUID --json` | A stored query's plan, subject to current dataset query permission. Caller SQL and files are refused. |
| `mb ops disk --json` | A fresh storage report. |
| `mb ops bench --scale 0.1 --json` | Isolated sample data only, no paid embeddings, finite scale greater than 0 and at most 10, with a 900-second wall cap. |
| `mb ops restore-test latest --json` | An encrypted backup restored into the isolated test database. An explicit backup ID also works. |
| `mb ops rollback --expect SERVED_RUN_ID --json` | Undo the explicitly named served run. The person chooses the expectation. |
| `mb ops refresh --json` | Start a run of the whole chain now. [Start a run now](#start-a-run-now) |

These commands support `--dry-run` and `--wait` (0-300 seconds, default 60; `mb ops refresh` follows its run for up to 14400 and does not wait by default). Acceptance is not completion. Inspect the returned request UUID with `mb ops request REQUEST_ID --watch --json`, and that of `mb ops refresh` with `mb ops refresh-status --id REQUEST_ID --json`. Pending work exits 1 with `ops.pending`; inspection without `--watch` makes one read. After an uncertain submission, inspect the request and never automatically resubmit, even if it returns 404.

Rollback without `--expect` only reads the confirmed serving stamp and refuses; it queues nothing. With an expectation, the worker checks the warehouse under the build lock. A changed run refuses without switching. A person inspects the refusal's value and decides again. See the [rollback reference](/docs/reference/cli/commands/#rollback-with-an-explicit-expectation) before recovery.

## Start a run now

When last night's load did not run, or failed, a person starts the whole chain without a shell on the server:

```bash
mb login --scopes ops:write --url https://metrics.example.com
mb ops refresh --url https://metrics.example.com --json
mb ops refresh-status --url https://metrics.example.com --json
```

It loads every source, rebuilds the models and publishes the reports, as a scheduled run does. Publishing checks the alert rules, which can send alerts, and starts the syncs that follow a publish, which send rows to outside systems. The answer counts both.

- The shipped policy lets an admin start a run. An existing project gets that rule with `mb access policies sync`. A project can give `run` to another role in `access/policies/ops.yaml`; that role needs `read` there too.
- One run is pending or running at a time. While a run goes, the scheduled one included, another is refused with the open run's request id.
- A run started by hand that is still going when a planned run is due takes its place: the planned run does not start. The missed-schedule alert `metrics_book_job_deadline_missed` can then fire although the data is fresh.
- `mb ops refresh-status` and `mb ops refresh --dry-run` say beforehand why a start would be refused.
- If a planned run would fall inside the usual duration of a run, or a rollback is being served, the command refuses and prints the exact command that confirms it. Nothing is sent until then. An open rollback refuses.
- A person may ask 5 times an hour. Everyone together may start `manual_runs_per_day` runs in one UTC day: 10 by default, 0 to 100 in `stack.yml`. 0 turns it off and hides the button. A chain started with `mbr run chain` on the host counts toward the day, and is not refused by it.
- Each start spends the one-hour grant, unless the API definitely refused. After `ops.write_uncertain`, read `mb ops refresh-status` and do not start another.
- If a runner dies, its run reads `stopped`. The build worker closes it within about a minute, and a new run can start.

The schedule does not change; it stays in git. A selection, `full_refresh` or `skip_load` stays an operator's `mbr run chain --args` on the host.

## Build only what changed

A chain builds the whole dbt project unless you name part of it. Its `select` and `exclude` arguments take dbt's own [node selection syntax](https://docs.getdbt.com/reference/node-selection/syntax). Each reaches `dbt build` as one argument and never through a shell. `exclude` arrives as you wrote it, and `select` with the marts your syncs send added to it:

```bash
mbr run chain --args '{"select": "state:modified+"}'
mbr run chain --args '{"select": "fct_orders+"}'
mbr run chain --args '{"exclude": "fct_events"}'
```

| Selector | Builds |
| --- | --- |
| `state:modified+` | the models whose code differs from what their data was built from, and everything downstream |
| `fct_orders+` | `fct_orders` and everything downstream of it |
| `+fct_orders` | `fct_orders` and everything upstream of it |
| `stg_orders+,+fct_orders` | the models between `stg_orders` and `fct_orders` |
| `tag:nightly`, `path:models/marts` | models with a tag, or under a folder |

`state:modified+` compares each model with the code its data was built from:

- A mart is compared with the run that is served now. After a rollback, that is the run you rolled back to.
- Any other model, seed or snapshot is compared with the last build that ran it, published or not.
- A model whose last build failed, or was cut off when the runner died, counts as changed. So does a model that was left out while something upstream of it changed.

So a named selection, an `exclude`, a failed build or an edit to `dbt_project.yml` does not cost you the comparison. The next `state:modified+` run builds what is still behind, and nothing else. A full run leaves nothing behind.

dbt does not compare `vars`. When one changed, the chain also builds every model whose code, configuration or macros read a `var`, and everything downstream.

Before it builds, the run prints one line: how many models it builds, and how many changed or are downstream of a change. The run's `dbt build` step records the selection under `detail.selection`, and its `dbt select` step the nodes under `detail.building`.

A `state:` run never turns into a full one. It refuses before it loads or builds anything when it has nothing to compare with, and names the command that builds everything:

| Code | Why |
| --- | --- |
| `state_baseline_missing` | Nothing has been published yet, or no run has a record to compare with: the last run by an older core built only part of the project, a later build failed or was stopped, a later build was never published, or `dbt_project.yml` or a package file changed since. |
| `state_baseline_unreadable` | The saved manifest of the served run or of the latest build cannot be read. |
| `state_baseline_project_changed` | `dispatch`, `quoting` or an `on-run-start` hook changed in `dbt_project.yml`, or a macro or `var` such a hook reads. Or an override of one of dbt's own macros changed, and the refusal names the macro. Each can change what any model returns. |

An override of one of dbt's own macros is a macro of your project or a package with the same name, such as `create_table_as`, also with an adapter's prefix, or any materialization or incremental strategy. dbt can build any model with it. So after you add, change or remove one, or a macro or `var` it reads, a `state:` run stops and prints the command that builds everything. It never starts that build by itself. An override whose text holds the word `context` makes every macro edit stop the run, since it may look up any macro by a name it puts together. A named selection costs the comparison too, while `dispatch`, `quoting` or a hook setting differs from the last build. Run the printed command once, and `state:modified+` works again. If an incremental model must not keep rows the old macro wrote, add `"full_refresh": true` to it.

A chain parses the project before it loads to find such a change, in its `dbt compare` step. With `"skip_load": true` the build's own `dbt select` step finds it.

A macro counts for every model that calls it, directly or through another macro. That includes an override of a package's macro, added or removed. It also counts when a macro is held in a variable, passed as an argument, or only named. Code that looks a macro up by a name it puts together, such as `context['mask_' ~ kind]`, counts as calling every macro of the project and its packages, so a change to any of them builds the models that use it.

Some changes count without a model's own file changing:

- `generate_alias_name`, `generate_schema_name` and `generate_database_name`. A change builds the models whose name in the warehouse it changes.
- The columns a `.yml` file declares, for a model whose code or macros read `model` or `graph`. Its own columns and those of the models and sources it reads count: their names, order, types, `meta` and tags, but not a description.
- The tags a `.yml` file or `dbt_project.yml` gives a model, for a model whose code or macros read `model`, `graph` or `config.get('tags')`. A tag change on a model whose code reads none of them selects nothing.

Some changes neither dbt nor the chain can see. Run a full chain after you change:

- an environment variable a model reads
- what a macro reads from the warehouse while dbt compiles, such as the columns of a table
- SQL that depends on when or how dbt runs, such as `run_started_at` or `flags.FULL_REFRESH`
- the `external_location` of a source
- what a macro reads about another model through `graph`, when the model that calls the macro has no `ref()` to it
- a `+tags` setting that a macro reads through a name it puts together, such as `config.get(key)`, or through a variable that holds `config`
- a column of a model that a macro finds through `graph` and the changed model does not `ref`
- an `on-run-end` hook that rewrites a table

When an incremental model changed, or something it reads did, new rows use the new code and the rows it already has stay as they are. The run names each such model and prints the command that rebuilds it, also under `detail.incremental_code_changed`. It does not rebuild by itself.

A mart dbt skips is served as the served generation has it, so its data is only as fresh as its last build, and the catalog shows that build's time. A mart that reads another mart through `ref` reads the copy served now. A test that ran on a skipped mart keeps its last result unless a model it reads was rebuilt.

A skipped model also keeps its policy tags. Its rows are from its last build, so each column keeps the tags it had then, and a `declassify` or a removed tag counts only once a run builds the model. If you change a model so that a column no longer needs its tag, build it in the same run, for example with `{"select": "fct_orders+"}`. An incremental model keeps its old rows, so add `"full_refresh": true` for one. A chain that leaves it out, and would lock a column that readers use, stops before publish with `policy_tags.new_locks_held`, and its error names the model to build. After a run that was stopped (except one of the same commit that had already named the models it would build, which leaves only those in doubt until a run builds them, or a saved target's run that had not started dbt), a build that dbt could not start because the project did not compile, a selection whose build failed, or a run that failed at its policy tag check, run a chain without `select` or `exclude` first: no later run can tell what that run left in the models that are not marts.

Some marts cannot be skipped:

- A mart that has never been served. The chain refuses with `partial_build_mart_unserved` and names it, on DuckDB after dbt has built and on BigQuery before. Nothing is published.
- A view or a function whose SQL changed. The warehouse runs a view's old SQL over the tables the run did build, while the policy tag check reads the SQL your project has now, so it could clear a tag that the old view still shows. The chain refuses with `partial_build_view_skipped` before dbt builds anything, and names the views to add to `select`. `state:modified+` always holds them.
- On BigQuery, a view or a function that reads a mart. Each run builds its marts in a dataset of its own, and a view names the dataset of the run that made it. Left out, it would show that run's old rows. The chain refuses with `partial_build_view_skipped` before dbt builds anything, and names what to add. `state:modified+` does not hold such a view when its SQL did not change, so name it beside: `{"select": "state:modified+ orders_view"}`. With many such views, add `config.materialized:view` instead, and `resource_type:function` if functions read marts.
- A mart a sync sends. A sync reads its mart's own build and tests, so the chain adds such marts to your selection and says so, also under `detail.selection.synced_marts_added`. If your `exclude` names one, the chain refuses with `partial_build_synced_mart_skipped` before dbt builds anything.

A view's SQL also changes with a macro or `var` it reads, with the SQL of an ephemeral model it reads, and when a model it reads gets another name in the warehouse. A model that was a view and is a table now counts until a run builds it. A view that is only behind, because something upstream of it changed, may be left out. After a build of a view that failed or was cut off, nothing says what SQL it has, so it counts as changed. If the list is long, the refusal names `state:modified+` instead, which holds them all and everything downstream of a change. Without any run to compare with, the refusal names the command that builds everything instead, because only a whole build gives the next run something to compare with. A chain that loads has already loaded by then, so add `"skip_load": true` when you run it again.

Partial builds work on DuckDB and on BigQuery. [Build part of a project](/docs/deploy/warehouses/#build-part-of-a-project) says what one costs on BigQuery. `state:modified+` selects changed code, not new data: a chain that should pick up new rows builds the models that read them.

### Skip loading the sources

A chain loads every source first, also when it builds one mart. A change to a model's code needs no new rows, so such a run can leave the load out:

```bash
mbr run chain --args '{"select": "fct_orders+", "skip_load": true}'
```

It builds from the rows the last load left. A chain loads unless you ask it not to, and a scheduled one always does. `mb ops run RUN_ID --json` shows such a run's `load` as `skipped`.

- The last load of all sources must have loaded each of them, and its run must have passed or gone on to dbt. Where a load of some sources (`sources`) came later, the newest one of each source must have passed too, and a source added since needs one. Otherwise the chain refuses with `chain_load_incomplete` before it builds anything, because a load that failed or was stopped may have left half of its rows. A load by a core without `skip_load` does not count, so load once after that upgrade.
- Every source and metric keeps the time its data last loaded, and the `transform_freshness` budget counts from the last load, not from this build.
- A pass is not reported to monitoring, so it cannot clear the alert of a chain that fails. A failure is reported, and its alert clears at the next chain that loads.
- A change under `pipelines/` or `records/`, such as a column to drop before load, takes effect at the next load. Run a full chain for it.

## Rebuild an incremental mart from scratch

An incremental model is added to on each run. When it has to be built again from nothing, such as after a column was removed or changed type, run the chain with `full_refresh` in the jobs service:

```bash
mbr run chain --args '{"full_refresh": true}' --json
```

This is dbt's `--full-refresh`: every incremental model the run builds starts over, keeping its partitioning and sort order, and table models build as they always do. On `duckdb`, add `"select": "<mart> +<mart>,config.materialized:table +<mart>,config.materialized:view"` to rebuild one mart with the tables and views it reads. `"+<mart>"` alone starts the incremental models it reads over as well, and one that holds rows its source has deleted loses them. The build step records `detail.full_refresh`. With `--json` the run's outcome and each step's measurements are one document on stdout and the job's own output goes to stderr.

A rebuild reads every source row again and publishes what it gives, so a closed period can change. Run `mb verify-baseline --json` before it. Afterwards run `mb verify --sha SHA --baseline FILE --pr-body NOTE --json`, where `SHA` is the deployed commit and `NOTE` holds an `expected_changes` section as a pull request does: `none`, or each metric you meant to change. `mb ops rollback` undoes a rebuild that moved one it should not have.

## Set budgets in git

Edit `perf/budgets.yml` in the project. For example:

```yaml
format: 1
budgets:
  - name: transform_wall_time
    measure: transform_wall_ms
    maximum: 300000
  - name: sales_query_p95
    measure: query_p95_ms
    maximum: 800
    selector: ecommerce_sales
  - name: step_peak_memory
    measure: step_peak_rss_bytes
    maximum: 2000000000
    selector: "*"
  - name: embedding_monthly_spend
    measure: embedding_month_micro_usd
    maximum: 5000000
```

These example limits mean five minutes, 800 ms, two billion bytes and five dollars. Use a dataset that exists in your project for the query selector. Memory selectors name a step or `*`. Transform and embedding budgets have no selector. Maximums are non-negative integers; embedding spend uses micro-dollars, never floats.

Run `mb fmt --json` to generate `.metrics_book/stack/monitoring/rules.yml` from the same budgets that `mb ops check --json` evaluates. The core checkout writes `stack/monitoring/rules.yml`. Run `mb check --json` before review. Do not raise a limit just to hide a regression.

## Monitor and recover

The monitoring profile ships VictoriaMetrics, vmalert, Alertmanager, Gatus, node_exporter and postgres_exporter. VictoriaMetrics keeps 31 days of samples. vmalert evaluates generated budget rules and disk projections. Alertmanager sends through native receivers configured by the operator. Gatus checks the public API health projection and scheduled job heartbeats. The runner pushes job duration, last-success time and exit code.

No monitoring port is public. Usage reads reach the fixed internal monitoring services through the API with ops/read permission. Missing monitoring refuses instead of inventing zeros. **Admin > Ops** gives each cause one row: "Needs attention" for a fault, "Not set up" for a part this server never had, with the checks that could not run named in it. A check that did not run never counts as passed. After a deploy, the checks that wait for the new version's first jobs share one row under "In progress", with the job that is queued or running and since when. The row becomes a warning when a job fails, when its runner is gone, when it runs for 6 hours, or when no job starts within 5 minutes. It goes away once a chain or transform has passed on the version. The slowest steps and queries there cover the latest passed run. The selected profile has no cAdvisor or container-mounted Docker socket. A trusted host timer supplies bounded inventory, image sizes, service labels, start times, CPU and memory through node_exporter textfiles. Stale inventory over 120 seconds fails; container restarts alert over a 15-minute window. Installing the trusted host collector (`host_metrics.service` and `host_metrics.timer`) and proving CPU and memory collection on Linux are operator work. An external uptime check is required because the VM cannot report its own death.

`metrics_book_job_deadline_missed` alerts when a scheduled job did not run on
time. It watches the schedule, not the data, so it counts only runs the schedule
started. A run started by hand that passes leaves the alert firing until the next
scheduled run. A run started by hand that takes a planned run's place can raise it
although the data is fresh: check **Data sources** for the last good load.

`metrics_book_anfra_process_down` alerts when one of several anfra processes
has not answered for two minutes. Pages still load from the others, only
slower. Run `docker compose ps -a anfra` to find the stopped one, then read its logs.

`metrics_book_host_core_handler_enabled` alerts when the host sends core dumps
to a program or socket for two minutes. `mb ops doctor` refuses that host in
`crash_dumps`. Every Compose service sets its soft and hard core limits to
1 byte, which blocks file and pipe dumps. A dependency can reopen its pipe
dump by setting its soft limit to 0. With prlimit(2), the caller's real uid
and gid must match the target's real, effective and saved ids. Those siblings
can lower each other's limits and already share /proc access when dumpable.
Socket handlers ignore both limits from Linux 6.16.
Every mbr process on Linux refuses an inherited hard limit of 0, including
the root entrypoint before it launches the secret provider. Only non-Linux keeps 0.
Start the container with `--ulimit core=1` (Compose: `ulimits: core: 1`), or
raise the hard core limit above 0 in the container runtime or for this login.
An unprivileged process cannot raise that inherited limit itself.
Compose and setrlimit use bytes; shell
`ulimit -c 1` means 512 bytes. Disable apport and persist the doctor's
suggested sysctl settings so a reboot cannot restore the handler.

The runner schedules nightly local age-encrypted app-database backups and monthly isolated restore tests. App backups exclude warehouse marts. Arrange separate warehouse backups and off-machine storage before loading business data. Never read backup keys or secret values through an agent.

Use the [VM deployment guide](/docs/deploy/vm/) for host setup and [How it grows](/docs/concepts/how-it-grows/) before moving parts to other machines. The [CLI reference](/docs/reference/cli/commands/) lists all flags and refusal behavior.

### Read a column profile

Open **Catalog → dbt models**, choose a model and select **Columns**. The last successful profile includes its capture time and the number of inspected rows. Open a column's distribution to see how the profiler classified it and which counts it measured. Boolean columns show true, false and null counts. Numeric columns show quantiles and a histogram of finite values. Text profiles can include length bands and empty strings. Fields outside the project's approved column list have no statistics.

Run `mb model profile MODEL --json` to read the same measurements or add `--request` to queue a new capture with an eligible sign-in. Opening the page reads saved results. In the synthetic ecommerce demo, open **Data sources → Resources → Columns** on a raw table to see its saved profile, or run `mb source profile raw_sample_ecommerce.order_lines --json`. Profiles can cover more columns than the 50-row preview displays. Select a column name to follow its lineage from source to mart. For a transformation that changes the grain or units, compare matching records and check the model SQL before interpreting a distribution change.

A comparison uses complete observations of two eligible publications with the same model definition, scope and column roles. Each percentage uses its own publication's row count. Unordered samples, legacy unclassified profiles and changed definitions can still be inspected individually when served, but have no drift comparison.

Scheduled checks reuse a typed profile for an unchanged published mart with the same approved columns and dataset scope. Its timestamp remains the time the data was actually measured. A new publication becomes eligible under the configured schedule. A manual request can take a fresh measurement.

#### Follow an order-line price into a metric

In the ecommerce demo, open the **Order lines** raw table under **Data sources**.
The source field `original_unit_price` is a list price in EUR per unit, including VAT.
Staging renames it to `list_unit_price_incl_vat_eur`.
Open the SQL for `int_orders_base__calculate_order_line_amounts` to see where the unit changes.
It multiplies the list price by quantity and divides by one plus the VAT rate to compute
`gross_sales_excl_vat_eur`, an amount per line excluding VAT.
The mart `fct_orders_base__order_lines` carries that amount forward.

From the mart's **Columns** tab, select `gross_sales_excl_vat_eur` and enable **Show metrics** in lineage.
Follow its semantic field to **Total gross sales excl VAT** or **Average markdown depth**.
**Discount rate** and **Markdown rate** depend on the total one step further downstream.
To reconcile the transformation numerically, join the stages on the same order-line IDs.
Two independent 10,000-row profile samples can have different medians even when every matching value is identical.
