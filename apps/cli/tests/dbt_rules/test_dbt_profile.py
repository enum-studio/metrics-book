"""The one dbt profile dev builds, the dbt rules and sqlfluff run with."""

import os
from pathlib import Path

import pytest
import yaml

from metrics_book.dbt_profile import (
    DEV_TARGET,
    DUCKDB_HEADROOM_SETTING,
    HEADROOM_RULE,
    PROFILE_NAME,
    duckdb_budget,
    duckdb_memory_limit,
    duckdb_target,
    main,
    postgres_target,
    write_profile,
)
from metrics_book.output.refusal import RefusalError


def read_target(out_dir: Path) -> dict[str, object]:
    profile = yaml.safe_load((out_dir / "profiles.yml").read_text())[PROFILE_NAME]
    assert profile["target"] == DEV_TARGET
    target: dict[str, object] = profile["outputs"][DEV_TARGET]
    return target


def test_a_duckdb_profile_attaches_the_lake_beside_the_build_file(
    tmp_path: Path,
) -> None:
    write_profile(tmp_path, duckdb_target(tmp_path / "build.duckdb"), DEV_TARGET)

    assert read_target(tmp_path) == {
        "type": "duckdb",
        "path": str(tmp_path / "build.duckdb"),
        "threads": 4,
        "config_options": {
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            "extension_directory": os.environ["MB_DUCKDB_EXTENSION_DIR"],
            "memory_limit": "1536MiB",
            "lock_configuration": True,
            "allowed_configs": ["enable_profiling", "profiling_output"],
        },
        "extensions": ["ducklake"],
        "attach": [
            {
                "path": f"ducklake:{tmp_path / 'lake/lake.ducklake'}",
                "alias": "lake",
                "options": {"data_path": f"{tmp_path / 'lake/data'}/"},
            }
        ],
    }


@pytest.mark.parametrize(
    ("files", "budget"),
    [
        ({"memory.max": "2684354560\n"}, "1536MiB"),
        ({"memory.max": "6g"}, "1536MiB"),
        ({"memory.max": str(6 * 2**30)}, "5120MiB"),
        ({"memory.max": str(8 * 2**30)}, "7168MiB"),
        ({"memory.max": str(512 * 2**30)}, "523264MiB"),
        ({"memory.max": str(2 * 2**30)}, "1024MiB"),
        ({"memory.max": "max\n"}, "1536MiB"),
        ({"memory.max": "0"}, "1536MiB"),
        ({"memory/memory.limit_in_bytes": str(6 * 2**30)}, "5120MiB"),
        ({"memory/memory.limit_in_bytes": "9223372036854771712"}, "1536MiB"),
        ({}, "1536MiB"),
    ],
    ids=[
        "v2 at the jobs default",
        "v2 unreadable number",
        "v2 at 6 GiB",
        "v2 at 8 GiB",
        "v2 at 512 GiB, no share left idle",
        "v2 at 2 GiB",
        "v2 without a limit",
        "v2 at zero",
        "v1 at 6 GiB",
        "v1 without a limit",
        "no cgroup",
    ],
)
def test_duckdb_takes_the_limit_less_the_headroom(
    tmp_path: Path,
    files: dict[str, str],
    budget: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(DUCKDB_HEADROOM_SETTING, raising=False)
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / name).write_text(text)

    assert duckdb_memory_limit(tmp_path) == budget


def test_an_unreadable_cgroup_limit_keeps_the_fixed_budget(tmp_path: Path) -> None:
    (tmp_path / "memory.max").mkdir()

    assert duckdb_memory_limit(tmp_path) == "1536MiB"


def test_an_operator_headroom_moves_the_budget_and_says_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(DUCKDB_HEADROOM_SETTING, str(2 * 2**30))

    assert duckdb_budget(8 * 2**30) == {
        "duckdb_memory_limit_mib": {
            "value": 6144,
            "source": "cgroup",
            "rule": "the container's limit less the headroom",
        },
        "duckdb_headroom_mib": {
            "value": 2048,
            "source": "env:DUCKDB_HEADROOM_BYTES",
            "rule": HEADROOM_RULE,
            "min": 512,
            "max": 7680,
        },
    }


@pytest.mark.parametrize(
    ("headroom", "limit", "suggestion"),
    [
        ("1g", 8 * 2**30, "from 536870912 to 8053063680"),
        (str(256 * 2**20), 8 * 2**30, "from 536870912 to 8053063680"),
        (str(8 * 2**30), 8 * 2**30, "from 536870912 to 8053063680"),
        ("", 768 * 2**20, "MB_JOBS_MEMORY"),
        ("\u00b2", 8 * 2**30, "from 536870912 to 8053063680"),
        ("9" * 5000, 8 * 2**30, "from 536870912 to 8053063680"),
    ],
    ids=[
        "not bytes",
        "below its floor",
        "leaves DuckDB nothing",
        "jobs too small",
        "a digit int() refuses",
        "too many digits",
    ],
)
def test_a_headroom_out_of_bounds_is_refused(
    monkeypatch: pytest.MonkeyPatch, headroom: str, limit: int, suggestion: str
) -> None:
    monkeypatch.setenv(DUCKDB_HEADROOM_SETTING, headroom)

    with pytest.raises(RefusalError) as refused:
        duckdb_budget(limit)

    (refusal,) = refused.value.refusals
    assert (refusal.code, refusal.field) == (
        "build.duckdb_headroom",
        DUCKDB_HEADROOM_SETTING,
    )
    assert refusal.suggestion is not None and suggestion in refusal.suggestion


def test_a_postgres_profile_reads_its_password_from_the_environment(
    tmp_path: Path,
) -> None:
    write_profile(tmp_path, postgres_target(25432), DEV_TARGET)

    assert read_target(tmp_path) == {
        "type": "postgres",
        "host": "127.0.0.1",
        "port": 25432,
        "user": "warehouse",
        "password": "{{ env_var('DBT_ENV_SECRET_WAREHOUSE_PASSWORD') }}",
        "dbname": "warehouse",
        "schema": "public",
        "threads": 4,
    }


def test_the_command_line_writes_the_same_profile(tmp_path: Path) -> None:
    code = main(
        [
            "--warehouse",
            "postgres",
            "--postgres-port",
            "25432",
            "--out-dir",
            str(tmp_path),
        ]
    )

    assert code == 0
    assert read_target(tmp_path) == dict(postgres_target(25432))


@pytest.mark.parametrize(
    ("warehouse", "flag"),
    [("duckdb", "--duckdb-path"), ("postgres", "--postgres-port")],
)
def test_the_command_line_names_the_address_a_warehouse_needs(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], warehouse: str, flag: str
) -> None:
    with pytest.raises(SystemExit) as raised:
        main(["--warehouse", warehouse, "--out-dir", str(tmp_path)])

    assert raised.value.code == 2
    assert flag in capsys.readouterr().err
    assert not (tmp_path / "profiles.yml").exists()
