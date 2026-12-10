# dbt stays on 1.12 until v2 can run the stack

Martin decided on 29 November 2026 to stay on `dbt-core==1.12.6` and decide on dbt v2 by 1 March 2027.
Until then, projects stay ready for v2 at little cost.
If the project ever moves, it moves to dbt-oss, never the proprietary Fusion build.

## Why not v2 now

dbt 2.0.0 shipped on 14 September 2026.
Its source is Apache 2.0, and dbt-oss is a build made only of that source.
The proprietary Fusion build adds column-level lineage, a language server and features that need an account.
`pip install dbt` installs the proprietary build.
The licence no longer blocks a move, but four things do:

1. **v2's DuckDB adapter cannot build marts in a DuckLake.**
   - The runner builds marts as tables of a DuckLake, and publish seals copies of its files.
     The profile loads the `ducklake` extension and attaches the lake, and the project's `generate_database_name` sends a mart there (`stack/runner/src/metrics_book_runner/warehouses/duckdb.py`).
   - The adapter built into v2 cannot do that: its bundled driver cannot load extensions.
     It also lacks plugins and Python models.
2. **v2 has no Postgres adapter.**
   Postgres is the second warehouse that every warehouse test passes on (AGENTS.md, rule 11).
3. **v2 downloads its DuckDB driver on first run.**
   That breaks the rule that every dependency is pinned, and it breaks offline image builds.
   The driver is also an older DuckDB (1.5.4) than the one the stack pins (1.5.6).
   Issue [dbt-labs/dbt#16897](https://github.com/dbt-labs/dbt/issues/16897) asks for a choice of version.
4. **Compatibility with the core is unproven.**
   The lineage guard, the catalog and policy tags read `manifest.json`, `compiled_code` and `depends_on` closely.
   v2 removes every deprecated feature.
   It also changes threading, compile error handling and unit test order.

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
  - a DuckDB adapter that loads extensions and attaches a DuckLake, on a pinned driver;
  - a Postgres adapter;
  - a clean `dbt parse --use-v2-parser` on the example project.
- **Otherwise,** the runner writes the lake's marts itself instead of through dbt-duckdb's attached lake, which removes the largest blocker, and this decision is revisited.

Sources, read 29 November 2026:
- [dbt Core v2 is here](https://docs.getdbt.com/blog/dbt-core-v2-is-here) (dbt Labs)
- [DuckDB Now Ships inside dbt v2](https://duckdb.org/2026/09/22/dbt-fusion) (DuckDB)
- [dbt v2 DuckDB adapter: what's built in and what's not](https://datapace.ai/blog/dbt-v2-duckdb-adapter)
- [dbt 2.0 and dbt Fusion: What Changed](https://datacoves.com/post/dbt-fusion) (Datacoves)
