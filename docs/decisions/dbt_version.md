# dbt stays on 1.12 until v2 can run the stack

Martin decided on 29 November 2026 to stay on `dbt-core==1.12.6` and decide on dbt v2 by 1 March 2027.
Until then, projects stay ready for v2 at little cost.
If the project ever moves, it moves to dbt-oss, never the proprietary Fusion build.

## Why not v2 now

dbt 2.0.0 shipped on 14 September 2026.
Its source is Apache 2.0, and dbt-oss is a build made only of that source.
The proprietary Fusion build adds column-level lineage, a language server and features that need an account.
`pip install dbt` installs the proprietary build.
The licence no longer blocks a move, but three things do.
Points 1 and 2 were tried on 29 December 2026 with dbt OSS 2.0.15; [what was tried](#what-was-tried-on-29-december-2026) is below.

1. **v2 leaves out parts of the runner's dbt profile, and says nothing.**
   - v2 can build marts in a DuckLake.
     An earlier version of this page said its driver could not load extensions; that is wrong for 2.0.15.
     With the shipped `generate_database_name`, tables, incremental models and data tests ran in an attached lake.
   - It ignores `config_options`, where the runner puts every DuckDB setting (`dbt_target` in `stack/runner/src/metrics_book_runner/warehouses/duckdb.py`).
     The build succeeded without a warning, but the configuration was not locked, extensions could install and load by themselves, and the memory limit was DuckDB's default.
     The lock is what keeps a project's SQL from changing those settings, so a move without it is a security regression.
   - `settings` is no way around it.
     v2 applies those after the extensions load, and `lock_configuration` there stopped every build we tried.
   - It installs `ducklake` into the user's home folder, over the network if it is not there, and does not read the folder the runner names, where the image bakes it in.
   - It ignores the `options` of an attached database.
     A lake made beforehand keeps its own data path, so this matters only where dbt makes the lake.
   - Python models are refused.

   dbt Labs' open issue for `config_options` is [dbt-labs/dbt#16926](https://github.com/dbt-labs/dbt/issues/16926), with a pull request, [#16961](https://github.com/dbt-labs/dbt/pull/16961).
2. **v2 downloads its DuckDB driver on first run, unless it is given one.**
   The driver it fetches is DuckDB 1.5.4, older than the 2.0.1 the stack pins, and a first run without a network fails.
   `ADBC_DRIVER_PATH` can point it at the DuckDB library in the pinned Python package.
   With that, and `ducklake` already in the home folder, it built offline on 1.5.6, the version the stack pinned then.
   It was not tried with 2.0.1.
   So this can be solved with pins, but nobody has built an image that way.
   Issue [dbt-labs/dbt#16897](https://github.com/dbt-labs/dbt/issues/16897) asks for DuckDB 2.
3. **Compatibility with the core is unproven.**
   The lineage guard, the catalog and policy tags read `manifest.json`, `compiled_code` and `depends_on` closely.
   v2 removes every deprecated feature.
   It also changes threading, compile error handling and unit test order.

v2's missing Postgres adapter was a reason too.
It no longer is: a project builds in DuckDB or BigQuery.
Snowflake is planned, and `mb check` refuses it.

The core's sqlglot column lineage covers what Fusion's proprietary lineage would add, so a move would gain no open feature the stack lacks.

## Staying ready for v2

- **No deprecation warnings.** A dbt deprecation warning in the template or the example project is a failure, because v2 removes everything deprecated.
- **No new features v2 lacks.** Do not build on dbt-duckdb plugins or Python models. The `ducklake` extension is the one extension dbt loads, and the image bakes it in.
- **A release check.** A release runs `dbt parse --use-v2-parser` with dbt 1.12 on the example project and reports what v2 would refuse. It runs at release only, not in `mb check`.

## When this stops being right

Decide by 1 March 2027.
dbt 1.12 has active support until 15 July 2027, per [Datacoves](https://datacoves.com/post/dbt-fusion).
Only that page gives the date, so confirm it before relying on it.
A migration needs months of slack before that date.

- **Plan the move** if v2 has gained three things by then:
  - `config_options` in its DuckDB profile, so the connection opens locked and loads `ducklake` from the image's folder;
  - an image build that gives it the pinned DuckDB and needs no network when it runs;
  - a clean `dbt parse --use-v2-parser`, and then a full build, on the example project.
- **Otherwise,** stay on 1.12 and revisit this decision before its support ends.

## What was tried on 29 December 2026

A small project on macOS (Apple silicon) with dbt OSS 2.0.15: a view, a table, an incremental model with `delete+insert` and with `merge`, and two data tests.
It ran with a plain profile and with one that has the same keys and lock as the runner's, written by hand, and dbt 1.12.6 with dbt-duckdb 1.11.0 ran the same project beside it.
The settings were read back from inside the build with `current_setting`.
dbt 1.12 applied all of them.
Each version also built on a lake the other had written.

Not tried: the runner itself, the jobs image or Linux, the example project, publishing a built lake, the lineage and catalog readers, profiling, a lake with a Postgres catalog, BigQuery, and Snowflake, which is planned.

Sources, read 29 November 2026. The adapter's behaviour above is from our own runs, which differ from the third one:
- [dbt Core v2 is here](https://docs.getdbt.com/blog/dbt-core-v2-is-here) (dbt Labs)
- [DuckDB Now Ships inside dbt v2](https://duckdb.org/2026/09/22/dbt-fusion) (DuckDB)
- [dbt v2 DuckDB adapter: what's built in and what's not](https://datapace.ai/blog/dbt-v2-duckdb-adapter)
- [dbt 2.0 and dbt Fusion: What Changed](https://datacoves.com/post/dbt-fusion) (Datacoves)
