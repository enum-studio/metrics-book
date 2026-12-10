"""The dbt profile that dev builds, `mb check`, sqlfluff and the runner run a dbt
project with.

One way to write it, so a build, a parse and a lint all read the same profile.
Only the target's name differs: dbt projects branch on `target.name`, so the
runner names its target prod and everything else names it dev.

On duckdb the target attaches a DuckLake beside the build file as `lake`, which
the project's `generate_database_name` builds every mart in (metrics_book.lake).
On postgres it reads DBT_ENV_SECRET_WAREHOUSE_PASSWORD, and the marts schema also
needs MB_RUN_ID (macros/generate_schema_name.sql).

As a command, `python -m metrics_book.dbt_profile`, it is what dev_build.sh calls.
"""

import argparse
from collections.abc import Mapping, Sequence
from pathlib import Path

import yaml

from metrics_book import lake

# The `profile:` every dbt_project.yml of a Metrics Book project names.
PROFILE_NAME = "metrics_book"
DEV_TARGET = "dev"
THREADS = 4
Target = Mapping[str, object]
# Project SQL runs on a dbt connection, so each opens with DuckDB's configuration
# locked: no SQL can move where extensions load from or turn a loader on. The two
# names left open are what the profiling pre-hook sets (macros/profiling.sql).
# It goes in `config_options`, and so does every other setting: dbt-duckdb applies
# `settings` to each cursor, which a locked DuckDB refuses.
DUCKDB_LOCK: Target = {
    "lock_configuration": True,
    "allowed_configs": ["enable_profiling", "profiling_output"],
}
# DuckDB's default budget is 80% of its container, 2,048 MiB of the jobs
# container's 2,560 MiB. That is too little room for dbt's own process and the
# worker, and the kernel killed dbt (docs/decisions/runner.md). Past its budget
# DuckDB spills to disk beside the build file. Dev builds and `mb check` use
# this; the runner's build takes the same share of its own container.
DUCKDB_MEMORY_LIMIT = "1536MiB"
# A cgroup limit this large is none: cgroup v1 writes about 8 EiB for none.
NO_MEMORY_LIMIT_BYTES = 2**50
# Room kept outside DuckDB for dbt's own process and the worker, in MiB, and the
# least DuckDB gets.
OUTSIDE_DUCKDB_MIB = 1024
MIN_DUCKDB_MIB = 512


def duckdb_target(path: Path, *, moved: bool = False) -> Target:
    """Builds into the DuckDB file at path, with the marts in the lake beside it.

    The extension loads as the connection opens, so the folder it loads from is a
    connection option. Call lake.prepare on the lake's
    folder before dbt runs, so it is made with the runner's options. moved: the
    lake was copied beside path from where it was made."""
    return {
        "type": "duckdb",
        "path": str(path),
        "threads": THREADS,
        "config_options": {
            **lake.config(),
            "memory_limit": DUCKDB_MEMORY_LIMIT,
            **DUCKDB_LOCK,
        },
        **lake.profile_target(path, moved=moved),
    }


def duckdb_memory_limit(cgroup: Path) -> str:
    """DuckDB's budget for a build in the container whose cgroup is mounted at
    cgroup: the smaller of 60% of its memory limit and the limit less 1,024 MiB,
    in whole MiB and at least 512 MiB. That is DUCKDB_MEMORY_LIMIT at the jobs
    container's default 2,560 MiB. Without a limit it can read, as on macOS or
    a container with none, it is DUCKDB_MEMORY_LIMIT."""
    for name in ("memory.max", "memory/memory.limit_in_bytes"):  # v2, then v1
        try:
            text = (cgroup / name).read_text().strip()
        except OSError:
            continue
        try:
            limit = int(text)
        except ValueError:
            break  # cgroup v2 writes "max" for none.
        if 0 < limit < NO_MEMORY_LIMIT_BYTES:
            mib = limit // 2**20
            budget = min(limit * 3 // 5 // 2**20, mib - OUTSIDE_DUCKDB_MIB)
            return f"{max(budget, MIN_DUCKDB_MIB)}MiB"
        break
    return DUCKDB_MEMORY_LIMIT


def postgres_target(port: int) -> Target:
    """Builds into the warehouse on 127.0.0.1:port."""
    return {
        "type": "postgres",
        "host": "127.0.0.1",
        "port": port,
        "user": "warehouse",
        "password": "{{ env_var('DBT_ENV_SECRET_WAREHOUSE_PASSWORD') }}",
        "dbname": "warehouse",
        "schema": "public",
        "threads": THREADS,
    }


def stand_in_target(warehouse_type: str) -> Target:
    targets: dict[str, Target] = {
        "duckdb": {
            "type": "duckdb",
            "path": ":memory:",
            "config_options": {**lake.CLOSED, **DUCKDB_LOCK},
        },
        "postgres": {
            "type": "postgres",
            "host": "localhost",
            "port": 5432,
            "user": "parse",
            "password": "",
            "dbname": "parse",
            "schema": "parse",
        },
        "bigquery": {
            "type": "bigquery",
            "method": "oauth-secrets",
            "token": "stand-in",
            "project": "stand-in",
            "dataset": "stand-in",
            "location": "EU",
            "threads": 1,
        },
        "snowflake": {
            "type": "snowflake",
            "account": "stand-in",
            "user": "stand-in",
            "password": "stand-in",
            "database": "stand_in",
            "warehouse": "stand-in",
            "schema": "stand-in",
            "threads": 1,
        },
    }
    return targets[warehouse_type]


# A parse or compile against a stand-in target sets these: Snowflake's
# connector otherwise probes cloud metadata endpoints as it loads.
STAND_IN_ENVIRONMENT = {"SNOWFLAKE_DISABLE_PLATFORM_DETECTION": "true"}

# The dbt packages that hold dbt's own macros and each adapter's.
ADAPTER_PACKAGES = frozenset(
    {"dbt", "dbt_duckdb", "dbt_postgres", "dbt_bigquery", "dbt_snowflake"}
)


def write_profile(out_dir: Path, target: Target, target_name: str) -> Path:
    """Writes out_dir/profiles.yml with target as the one output, named
    target_name, and returns it."""
    outputs = {target_name: dict(target)}
    profiles = {PROFILE_NAME: {"target": target_name, "outputs": outputs}}
    path = out_dir / "profiles.yml"
    path.write_text(yaml.safe_dump(profiles))
    return path


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.dbt_profile", description=__doc__
    )
    parser.add_argument("--warehouse", choices=("duckdb", "postgres"), required=True)
    parser.add_argument("--duckdb-path", type=Path, help="the file, for duckdb")
    parser.add_argument("--postgres-port", type=int, help="on 127.0.0.1, for postgres")
    parser.add_argument("--out-dir", type=Path, required=True)
    arguments = parser.parse_args(argv)

    if arguments.warehouse == "duckdb":
        if arguments.duckdb_path is None:
            parser.error("--duckdb-path is required for duckdb")
        target = duckdb_target(arguments.duckdb_path)
        lake.prepare(lake.folder_of(arguments.duckdb_path))
    else:
        if arguments.postgres_port is None:
            parser.error("--postgres-port is required for postgres")
        target = postgres_target(arguments.postgres_port)
    write_profile(arguments.out_dir, target, DEV_TARGET)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
