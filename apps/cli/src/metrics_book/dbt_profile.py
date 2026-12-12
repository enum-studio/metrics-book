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
import os
from collections.abc import Mapping, Sequence
from pathlib import Path

import yaml

from metrics_book import lake
from metrics_book.output import codes
from metrics_book.output.refusal import refuse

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
# DuckDB's budget where no container limit can be read: dev builds on macOS and
# `mb check`. Past its budget DuckDB spills to disk beside the build file. In a
# container the runner takes its container's limit less DUCKDB_HEADROOM_BYTES
# (docs/decisions/runner.md, dbt's memory).
DUCKDB_MEMORY_LIMIT = "1536MiB"
# A cgroup limit this large is none: cgroup v1 writes about 8 EiB for none.
NO_MEMORY_LIMIT_BYTES = 2**50
# The operator's setting: the part of the container's memory DuckDB's budget
# leaves for dbt's own process, the worker and the memory DuckDB does not count.
DUCKDB_HEADROOM_SETTING = "DUCKDB_HEADROOM_BYTES"
DEFAULT_DUCKDB_HEADROOM_BYTES = 1024 * 2**20
# Its bounds: at least what dbt and the worker hold beside DuckDB, and never so
# much that DuckDB gets less than MIN_DUCKDB_MIB.
MIN_DUCKDB_HEADROOM_BYTES = 512 * 2**20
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


def container_memory_limit(cgroup: Path) -> int | None:
    """The memory limit, in bytes, of the container whose cgroup is mounted at
    cgroup, or None where it has none or none can be read, as on macOS."""
    for name in ("memory.max", "memory/memory.limit_in_bytes"):  # v2, then v1
        try:
            text = (cgroup / name).read_text().strip()
        except OSError:
            continue
        try:
            limit = int(text)
        except ValueError:
            return None  # cgroup v2 writes "max" for none.
        return limit if 0 < limit < NO_MEMORY_LIMIT_BYTES else None
    return None


def duckdb_headroom_bytes(limit: int, held_bytes: int = 0) -> int:
    """DUCKDB_HEADROOM_BYTES from the environment, or its default, checked
    against a container limit of limit bytes. A load passes held_bytes, the
    peak memory its own process reached before DuckDB opens to load, and gets
    at least that plus MIN_DUCKDB_HEADROOM_BYTES, so what it still holds
    stays outside DuckDB's budget; DuckDB never gets less than MIN_DUCKDB_MIB."""
    text = os.environ.get(DUCKDB_HEADROOM_SETTING, "")
    if not text:
        headroom = DEFAULT_DUCKDB_HEADROOM_BYTES
    else:
        # ASCII digits only and at most 20 of them: int() refuses some other
        # Unicode digits and anything past 4,300 digits.
        plain = text.isascii() and text.isdigit() and len(text) <= 20
        headroom = int(text) if plain else -1
    most = limit - MIN_DUCKDB_MIB * 2**20
    if not MIN_DUCKDB_HEADROOM_BYTES <= headroom <= most:
        suggestion = (
            f"Set {DUCKDB_HEADROOM_SETTING} to a whole number of bytes from "
            f"{MIN_DUCKDB_HEADROOM_BYTES} to {most}, or unset it for "
            f"{DEFAULT_DUCKDB_HEADROOM_BYTES}"
            if most >= MIN_DUCKDB_HEADROOM_BYTES
            else "Give jobs more memory with MB_JOBS_MEMORY (deploy/vm.md)"
        )
        raise refuse(
            codes.BUILD_DUCKDB_HEADROOM,
            f"{DUCKDB_HEADROOM_SETTING} leaves DuckDB at least {MIN_DUCKDB_MIB} MiB "
            f"of the jobs container's {limit // 2**20} MiB and keeps at least "
            f"{MIN_DUCKDB_HEADROOM_BYTES // 2**20} MiB outside it",
            field=DUCKDB_HEADROOM_SETTING,
            value=text[:64] or headroom,
            suggestion=suggestion,
        )
    if held_bytes:
        headroom = min(max(headroom, held_bytes + MIN_DUCKDB_HEADROOM_BYTES), most)
    return headroom


def duckdb_budget(
    limit: int | None, held_bytes: int = 0
) -> dict[str, dict[str, object]]:
    """DuckDB's budget in a container with a memory limit of limit bytes (None:
    none), and the headroom it leaves, each with where it came from: what
    duckdb_memory_limit gives the runner, for a command to report. A load
    passes the memory its process holds; a build passes none."""
    if limit is None:
        mib = int(DUCKDB_MEMORY_LIMIT.removesuffix("MiB"))
        return {
            "duckdb_memory_limit_mib": {"value": mib, "source": "default"},
        }
    headroom = duckdb_headroom_bytes(limit, held_bytes)
    return {
        "duckdb_memory_limit_mib": {
            "value": (limit - headroom) // 2**20,
            "source": "cgroup",
            "rule": "the container's limit less the headroom",
        },
        "duckdb_headroom_mib": {
            "value": headroom // 2**20,
            "source": (
                f"env:{DUCKDB_HEADROOM_SETTING}"
                if os.environ.get(DUCKDB_HEADROOM_SETTING)
                else "default"
            ),
            "rule": HEADROOM_RULE,
            "min": MIN_DUCKDB_HEADROOM_BYTES // 2**20,
            "max": limit // 2**20 - MIN_DUCKDB_MIB,
        },
    }


HEADROOM_RULE = (
    f"{DUCKDB_HEADROOM_SETTING} (default {DEFAULT_DUCKDB_HEADROOM_BYTES // 2**20} "
    "MiB); a load takes at least the peak memory its process reached before "
    f"DuckDB opens to load, plus {MIN_DUCKDB_HEADROOM_BYTES // 2**20} MiB, and "
    f"leaves DuckDB at least {MIN_DUCKDB_MIB} MiB"
)


def duckdb_memory_limit(cgroup: Path, held_bytes: int = 0) -> str:
    """DuckDB's budget in the container whose cgroup is mounted at cgroup: its
    memory limit less the headroom, in whole MiB. For a build that is
    DUCKDB_MEMORY_LIMIT at the jobs container's 2,560 MiB and the default
    headroom; a load's headroom grows with what its process holds. Without a
    limit it can read, as on macOS or a container with none, it is
    DUCKDB_MEMORY_LIMIT."""
    budget = duckdb_budget(container_memory_limit(cgroup), held_bytes)
    return f"{budget['duckdb_memory_limit_mib']['value']}MiB"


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
