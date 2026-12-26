# DuckDB serves, and a cloud warehouse only builds

DuckDB serves every project. Postgres is the app database, not a warehouse.
With `bigquery`, dlt loads and dbt builds in BigQuery, and each run's finished marts are copied to DuckDB on the server, which publishes, serves and rolls back.
`bigquery` is supported: the whole stack passed on a real account on 24 December 2026 ("Real account run: bigquery" below). That run was a small shop on a laptop, and the docs say so. On a Linux server only a first chain and its questions have run. No run has measured a mart of many gigabytes.
`snowflake` is planned as a place to build, and `mb check` refuses it with `warehouse.build_not_ready`.
The design, and why serving from a cloud warehouse or from Postgres was removed on 23 December 2026, is in `docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md`.
One way of serving means one set of answers, one security boundary for anfra and no bill per question.
A support claim for a warehouse still needs a recorded real-account run.
Revisit this if a project needs pages over data that one server cannot hold.

## Real account run: bigquery

`apps/site/src/pages/test_warehouse_status.py` reads this section: without it the site and
the docs may not call BigQuery supported.

Date: 2026-12-24
Commit: 0c08bdb9

`stack/e2e_real/test_real_account.py` on a disposable project, in Docker on a laptop, with the
e-commerce example at scale 0.1.

```json
{
  "result": "passed",
  "steps": {
    "first_chain": {"seconds": 437.1, "billed_bytes": 6547308544},
    "golden_questions": {"asked": 120, "right": 120, "to_the_last_decimal": 110, "billed_bytes": 0},
    "second_chain": {"seconds": 358.9, "billed_bytes": 6566182912},
    "rollback": {"seconds": 6.5, "billed_bytes": 0},
    "prune": {"seconds": 4.9, "billed_bytes": 0}
  }
}
```

## Keep cloud adapters in optional jobs images

Optional extras keep the default jobs image small and pin each cloud adapter's dependencies.
Image selection reads the runner manifest, bundled into CLI wheels for release builds.
`docker image inspect --format '{{.Size}}'` measured these bytes on 2026-11-03 (`linux/arm64`).

| Jobs image | Bytes |
| --- | ---: |
| Plain at base `732a5bae` | 1,057,226,743 |
| Plain | 1,057,000,935 |
| BigQuery extra | 1,756,691,065 |
| Snowflake extra | 1,135,587,168 |

The plain image shrank by 225,808 bytes (0.0214%) from the independently rebuilt base, within the 1% guard.
Revisit separate images if dependency changes make their size differences negligible.

## Retain schemas when pruning Snowflake

Martin approved this decision on 6 November 2026: planned Snowflake prune drops
reviewed tables and views only. `warehouse_drops.yml`'s raw schemas scope table authorization through
dlt metadata; they do not authorize dropping their containers on this warehouse.
The plan and applied outcome report `retained_schemas` and advice for a person to
inspect and drop them manually. An emptied schema costs nothing.

[DROP SCHEMA RESTRICT](https://docs.snowflake.com/en/sql-reference/sql/drop-schema)
guards foreign key references, not schema contents. SHOW cannot prove emptiness:
it lists only objects visible to the role, and tables and views are not every
object a schema can contain. Prune leaves stages, pipes, sequences, file formats,
policies and any concurrently created or hidden objects intact.

There is no prune transaction. A failed drop leaves earlier drops done.
The next run replans what remains. `_dlt_version` is dropped last among tables
so its metadata still authorizes a retry after a partial drop.
An apply replans once at its start. It uses the shared nontransactional planner,
metadata-last ordering and durable checkpoints. A retry may only narrow the latest
recorded remainder and retains the first attempt's warehouse-clock cutoff.
Snowflake reads that clock with `SELECT CURRENT_TIMESTAMP()` and object creation
times from SHOW's `created_on`. Missing, naive or newer creation times refuse.
Creation time and the lock are checked before each drop. A cutoff later than the
warehouse clock refuses with `prune_future_cutoff`. Stateless pre-drop refusals
leave the previous checkpoint intact. Missing, malformed or in-flight checkpoints
block retry rather than guessing which drops landed.
Those checks cannot fence a replacement after its metadata read or a drop already
in flight after lock loss. Schemas are named as retained only when visible in SHOW.

Unreadable view definitions and unresolved dependent kinds block an entry.
A SHOW error also blocks it, including insufficient privilege.
[SHOW's row limit](https://docs.snowflake.com/en/sql-reference/sql/show-objects)
is handled by refusing any result with at least 10,000 rows rather than paging.
This does not detect permission-limited results: an empty result can mark an entry
applied while hidden objects remain. A successful entry is one shot by ID, including
an empty plan; it does not replan forever because a schema was retained.
Real-account SHOW output and objects in other databases remain unproven.

Revisit retaining schemas only when deletion can prove that no unreviewed object
will be removed, including concurrent creation and objects hidden from the role.

## Build each run in its own dataset

BigQuery builds marts in a dataset per run, `marts__<first 12 UUID hex>`, so a failed build cannot replace what is served.
A dataset is deleted, copied from or built into only when its run labels, this
installation's id and its whole access list are right. The id is one row of the
app database, `installation`, so two stacks in one Google Cloud project leave each
other's datasets alone. A restored copy of that database has the same id and must
use another project. None of this protects against a principal that can rewrite
labels and access lists. Real IAM must restrict those writers.
Prune examines dependencies only inside the configured project or database.
Dependents elsewhere are invisible. Drops are not transactional, so a later drop can fail after earlier drops landed.
No backup covers the cloud warehouse; reloading cannot recover rows a source has lost.

A build starts from the served run's dataset: its incremental marts are copied into the new run's before dbt starts.
A build of part of the project copies every served mart it leaves out as well, because a model it builds may read one and the next run starts from this dataset. Copy jobs are free, and each kept run then stores a full set of marts.
On the server such a mart stays as the served generation has it, so no query reads it.
A view or a function that reads a mart names the dataset of the run that made it, so a build that leaves one out is refused. Building it unasked was not chosen: a run would then build, and be billed for, more than a person named.
A materialized view of a mart is refused in every build, because dbt refreshes one that is there and keeps its old SQL.
So a run whose tests or copy failed, or that was rolled back, is never built on.
If the served dataset has lost such a mart, or if nothing is served though runs were published and the project has an incremental mart, the run refuses with `build.served_mart_missing` before it builds, because building the mart from nothing would drop every row its sources no longer hold.
It refuses before the load where a run built the same commit before.
A person then restores what is missing, or runs with `full_refresh`.
The dataset of a run goes when its sealed generation does, and a failed run's goes when the next build starts.
Where the server does not serve the run published last, as with a lost volume or an older backup, every published run's dataset stays until another run is published.
The dataset of a run the app database does not know, after a restore of that database, is never dropped by the core.
Revisit the copy when a project's kept copies cost more than its queries.

## Copy a mart by the partitions BigQuery says have changed

A mart that is `incremental` and partitioned by a date or time column is copied to the server by its changed partitions, and every other mart whole.
A partition is read when BigQuery's record of it, its rows, logical bytes or modified time, moved between the start of the build and its end, or when the served lake holds another number of its rows.
No column of the project decides it: a filter on `created_at` misses a later change, and one on `updated_at` misses a deleted row.
No state is kept between runs, so a failed run or a rollback has nothing to put right.
In doubt the mart is read whole, because reading too much costs money and reading too little serves a wrong number.
The step that counts the lake's rows holds no credential, and runs before the limits are checked.
Google does not say how soon `INFORMATION_SCHEMA.PARTITIONS` shows a change, and the view is in preview. A late record of an update that keeps the number of rows would serve the old value, so a table that changed after its newest partition is read whole.
On the trial account the view showed each of 35 writes at once.
Revisit the comparison if whole reads for that reason become common.
Revisit when a project changes a few rows in many partitions each night, which reads each of them whole, or when a warehouse without such a record builds.
The rules are in D5 of `docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md`.

## Turn JIT off on the stack's Postgres

The stack's Postgres runs with `jit=off`, a server flag in the postgres `command`.
It was measured on 22 November 2026, when Postgres still served marts: on one CPU, JIT compiled each parallel worker's code and took 10.8 s of a 15.8 s query.
Postgres is now only the app database, whose queries are short, so compiled expressions have even less to pay back.
Revisit JIT when an app database query runs long enough to pay back its compile time.
Measure with `explain (analyze)` and `jit` on and off.

## What remains unproven

Both tests of `stack/e2e_real` passed on a real BigQuery account. What they showed is in `docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md`, under "What the real account showed". Stand-ins, hand-written artifacts and offline compilation cannot close these.

- That the contract forms run on a real warehouse, and that contract type names match what each warehouse reports.
- The real `catalog.json` of each dbt adapter. The fixture is hand-written from dbt's documented shape.
- BigQuery: a second chain and a rollback on a Linux server, a mart of many gigabytes, and server deadlines.
- BigQuery: how soon `INFORMATION_SCHEMA.PARTITIONS` shows a write on a busy day. Google promises nothing.
- Snowflake: key-pair login, dlt's stage load, dbt build, session parameters, stage hostnames, SHOW output, objects in other databases and `DROP SCHEMA ... RESTRICT`.

Only a maintainer runs the real-account tests, because they need a real account and spend money (`docs/agents/checking.md`).
After a passing run, the reviewer records a section headed `Real account run: <name>` at level two.
It must contain `Date: YYYY-MM-DD`, `Commit: <git sha>` and a fenced JSON object with `result: "passed"` from the run.
The status guard requires that evidence separately for each warehouse before accepting a support claim.
