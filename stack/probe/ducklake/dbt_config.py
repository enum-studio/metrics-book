# ruff: noqa: E501  (probe SQL reads better on one line)
"""What dbt-duckdb 1.11 does with a DuckLake on a DuckDB-file catalog (spec D2, D8, D16, D17).

Builds a small project twice in a scratch folder: raw in build.duckdb, marts in
an attached file-catalog lake chosen by a generate_database_name macro. Checks:
- `partitioned_by` and `sorted_by` reach the lake for a `table`, a contracted
  `table`, a `delete+insert` incremental and a `microbatch` incremental;
- the second build increments, and the files stay partitioned and sorted;
- `dbt docs generate` lists the lake's marts and their columns in catalog.json.

  uv run python stack/probe/ducklake/dbt_config.py --scratch DIR
"""

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

import duckdb

PROJECT = {
    "dbt_project.yml": """
name: probe
version: "1.0.0"
config-version: 2
profile: probe
models:
  probe:
    staging: {materialized: table}
    marts: {materialized: table}
""",
    "macros/generate_database_name.sql": """
{% macro generate_database_name(custom_database_name, node) -%}
  {%- if node is not none and node.fqn[1] == 'marts' -%}lake{%- else -%}{{ target.database }}{%- endif -%}
{%- endmacro %}
""",
    "models/staging/stg_days.sql": """
select d::date as d, i % 97 as k, (i * 7) % 1000 as amount
from range(date '2025-01-01', date '2026-12-31', interval 1 day) t(d), range(0, {{ var('rows', 2000) }}) r(i)
""",
    "models/marts/fct_table.sql": """
{{ config(partitioned_by=['year(d)', 'month(d)'], sorted_by=['d']) }}
select * from {{ ref('stg_days') }}
""",
    "models/marts/fct_contract.sql": """
{{ config(partitioned_by=['year(d)', 'month(d)'], sorted_by=['d']) }}
select d, k, amount from {{ ref('stg_days') }}
""",
    "models/marts/fct_contract.yml": """
models:
  - name: fct_contract
    config: {contract: {enforced: true}}
    columns:
      - {name: d, data_type: date}
      - {name: k, data_type: bigint}
      - {name: amount, data_type: bigint}
""",
    "models/marts/fct_incr.sql": """
{{ config(materialized='incremental', incremental_strategy='delete+insert', unique_key='d',
          partitioned_by=['year(d)', 'month(d)'], sorted_by=['d']) }}
select * from {{ ref('stg_days') }}
{% if is_incremental() %} where d >= (select max(d) - interval 3 day from {{ this }}) {% endif %}
""",
    "models/marts/fct_micro.sql": """
{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='d',
          batch_size='day', begin='2026-11-01', lookback=2,
          partitioned_by=['year(d)', 'month(d)'], sorted_by=['d']) }}
select * from {{ ref('stg_days_events') }}
""",
    "models/staging/stg_days_events.sql": """
{{ config(event_time='d') }}
select * from {{ ref('stg_days') }}
""",
}


def profile(root: Path) -> str:
    return f"""
probe:
  target: dev
  outputs:
    dev:
      type: duckdb
      path: {root}/build.duckdb
      threads: 4
      attach:
        - path: "ducklake:{root}/lake.ducklake"
          alias: lake
          options: {{data_path: "{root}/lake/"}}
"""


def dbt(root: Path, *arguments: str) -> dict:
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "dbt.cli.main",
            *arguments,
            "--project-dir",
            str(root),
            "--profiles-dir",
            str(root),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    tail = [
        line
        for line in result.stdout.splitlines()
        if "ERROR" in line
        or "Warning" in line
        or "Completed" in line
        or "Done." in line
    ]
    return {"exit": result.returncode, "lines": tail[-12:]}


def lake_state(root: Path) -> dict:
    con = duckdb.connect()
    con.execute(f"attach 'ducklake:{root}/lake.ducklake' as lake (read_only)")
    state = {}
    for table in ("fct_table", "fct_contract", "fct_incr", "fct_micro"):
        files = [
            row[0]
            for row in con.execute(
                f"select data_file from ducklake_list_files('lake', '{table}', schema => 'main')"
            ).fetchall()
        ]
        ordered = []
        for path in files:
            stats = con.execute(
                f"select stats_min, stats_max from parquet_metadata('{path}') where path_in_schema = 'd' order by row_group_id"
            ).fetchall()
            ordered.append(
                all(stats[i][1] <= stats[i + 1][0] for i in range(len(stats) - 1))
            )
        state[table] = {
            "rows": con.execute(f"select count(*) from lake.main.{table}").fetchone()[
                0
            ],
            "files": len(files),
            "hive_folders": all("year=" in p and "month=" in p for p in files),
            "row_groups_in_order": all(ordered),
            "max_day": str(
                con.execute(f"select max(d) from lake.main.{table}").fetchone()[0]
            ),
        }
    return state


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scratch", type=Path, required=True)
    options = parser.parse_args()
    root = options.scratch / "dbt-config"
    shutil.rmtree(root, ignore_errors=True)
    for name, text in PROJECT.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text.lstrip())
    (root / "profiles.yml").write_text(profile(root))
    report: dict = {"first": dbt(root, "build", "--vars", "{rows: 2000}")}
    report["after_first"] = lake_state(root)
    report["second"] = dbt(root, "build", "--vars", "{rows: 2000}")
    report["after_second"] = lake_state(root)
    report["docs"] = dbt(root, "docs", "generate")
    catalog = json.loads((root / "target" / "catalog.json").read_text())
    report["catalog_nodes"] = {
        key.split(".")[-1]: {
            "database": node["metadata"]["database"],
            "columns": len(node["columns"]),
        }
        for key, node in catalog["nodes"].items()
    }
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
