"""The one dbt profile dev builds, the dbt rules and sqlfluff run with."""

from pathlib import Path

import pytest
import yaml

from metrics_book.dbt_profile import (
    DEV_TARGET,
    PROFILE_NAME,
    duckdb_target,
    main,
    postgres_target,
    write_profile,
)


def read_target(out_dir: Path) -> dict[str, object]:
    profile = yaml.safe_load((out_dir / "profiles.yml").read_text())[PROFILE_NAME]
    assert profile["target"] == DEV_TARGET
    target: dict[str, object] = profile["outputs"][DEV_TARGET]
    return target


def test_a_duckdb_profile_reads_where_the_marts_go_from_the_environment(
    tmp_path: Path,
) -> None:
    write_profile(tmp_path, duckdb_target(tmp_path / "build.duckdb"), DEV_TARGET)

    assert read_target(tmp_path) == {
        "type": "duckdb",
        "path": str(tmp_path / "build.duckdb"),
        "external_root": "{{ env_var('MB_RUN_MARTS_DIR') }}",
        "threads": 4,
        "settings": {"memory_limit": "1536MiB"},
    }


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
