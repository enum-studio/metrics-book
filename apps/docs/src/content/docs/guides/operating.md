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

These commands support `--dry-run` and `--wait` (0-300 seconds, default 60). Acceptance is not completion. Inspect the returned request UUID with `mb ops request REQUEST_ID --watch --json`. Pending work exits 1 with `ops.pending`; inspection without `--watch` makes one read. After an uncertain submission, inspect the request and never automatically resubmit, even if it returns 404.

Rollback without `--expect` only reads the confirmed serving stamp and refuses; it queues nothing. With an expectation, the worker checks the warehouse under the build lock. A changed run refuses without switching. A person inspects the refusal's value and decides again. See the [rollback reference](/docs/reference/cli/commands/#rollback-with-an-explicit-expectation) before recovery.

## Build only what changed

A chain builds the whole dbt project unless you name part of it. Its `select` and `exclude` arguments take dbt's own [node selection syntax](https://docs.getdbt.com/reference/node-selection/syntax) and reach `dbt build` unchanged, each as one argument and never through a shell:

```bash
mbr run chain --args '{"select": "state:modified+"}'
mbr run chain --args '{"select": "fct_orders+"}'
mbr run chain --args '{"exclude": "fct_events"}'
```

| Selector | Builds |
| --- | --- |
| `state:modified+` | the models whose code changed since the last published full build, and everything downstream |
| `fct_orders+` | `fct_orders` and everything downstream of it |
| `+fct_orders` | `fct_orders` and everything upstream of it |
| `stg_orders+,+fct_orders` | the models between `stg_orders` and `fct_orders` |
| `tag:nightly`, `path:models/marts` | models with a tag, or under a folder |

`state:modified+` compares against the manifest of the run that is served now, and only when three things hold:

- That run built the whole project, or built `state:modified+` with no `exclude` against such a baseline. Any other selection leaves marts built from older code.
- Nothing was built after it, not even a build that failed, was never published, was rolled back from or was stopped when the runner died. Such a build may have left other code behind.
- Its `dbt_project.yml`, `packages.yml` and `dependencies.yml` are the ones the chain reads now. dbt's own comparison does not see a changed `var`.

Otherwise the chain builds everything the rest of its selection allows, and the build step records `fallback: no_state_baseline`, or `state_baseline_unreadable` when the baseline's saved manifest cannot be read. dbt does not compare environment variables either: after changing one a model reads, run a full chain. Each build step records its selection under `detail.selection`, which `mb ops run RUN_ID --json` shows.

A mart dbt skips is served as the served generation has it, so its data is only as fresh as its last build, and the catalog shows that build's time. A mart that reads another mart through `ref` reads the copy served now. A test that ran on a skipped mart keeps its last result unless a model it reads was rebuilt.

A skipped model also keeps its policy tags. Its rows are from its last build, so each column keeps the tags it had then, and a `declassify` or a removed tag counts only once a run builds the model. If you change a model so that a column no longer needs its tag, build it in the same run, for example with `{"select": "fct_orders+"}`. An incremental model keeps its old rows, so add `"full_refresh": true` for one. A chain that leaves it out, and would lock a column that readers use, stops before publish with `policy_tags.new_locks_held`, and its error names the model to build. After a run that was stopped, a build that dbt could not start because the project did not compile, a selection whose build failed, or a run that failed at its policy tag check, run a chain without `select` or `exclude` first: no later run can tell what that run left in the models that are not marts.

Some marts cannot be skipped:

- A mart that has never been served. The chain refuses with `partial_build_mart_unserved` and names it.
- A mart a sync sends. A sync reads its mart's own build and tests, so the chain refuses with `partial_build_synced_mart_skipped`. A project with a sync can still run `state:modified+` with the synced marts added to `select`, but such a run is not a baseline, so the next `state:` run after it builds everything.

Both refusals come after dbt has built, and nothing is published. Partial builds work on DuckDB; other warehouses refuse them with `partial_build_unsupported` before the chain loads anything. `state:modified+` selects changed code, not new data: a chain that should pick up new rows builds the models that read them.

### Skip loading the sources

A chain loads every source first, also when it builds one mart. A change to a model's code needs no new rows, so such a run can leave the load out:

```bash
mbr run chain --args '{"select": "fct_orders+", "skip_load": true}'
```

It builds from the rows the last load left. A chain loads unless you ask it not to, and a scheduled one always does. `mb ops run RUN_ID --json` shows such a run's `load` as `skipped`.

- The last load must have loaded every source the project has now, and its run must have passed or gone on to build. Otherwise the chain refuses with `chain_load_incomplete` before it builds anything, because a load that failed or was stopped may have left half of its rows. A load by a core without `skip_load` does not count, so load once after that upgrade.
- Every source and metric keeps the time its data last loaded, and the `transform_freshness` budget counts from the last load, not from this build.
- A pass is not reported to monitoring, so it cannot clear the alert of a chain that fails. A failure is reported, and its alert clears at the next chain that loads.
- A change under `pipelines/` or `records/`, such as a column to drop before load, takes effect at the next load. Run a full chain for it.

## Rebuild an incremental mart from scratch

An incremental model is added to on each run. When it has to be built again from nothing, such as after a column was removed or changed type, run the chain with `full_refresh` in the jobs service:

```bash
mbr run chain --args '{"full_refresh": true}' --json
```

This is dbt's `--full-refresh`: every incremental model the run builds starts over, keeping its partitioning and sort order, and table models build as they always do. On `duckdb`, add `"select": "+<mart>"` to rebuild one mart and its upstream models. The build step records `detail.full_refresh`. With `--json` the run's outcome and each step's measurements are one document on stdout and the job's own output goes to stderr.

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

Scheduled checks reuse a typed profile for an unchanged published mart with the same approved columns and dataset scope. Its timestamp remains the time the data was actually measured. A new publication becomes eligible under the configured schedule. A manual request can take a fresh measurement. BigQuery and Snowflake do not execute column profiling queries.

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
