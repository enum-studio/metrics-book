"""The local lake mb builds marts in: made with the runner's options, kept to
few files, and loaded only from the extension the jobs image pins."""

import json
import subprocess
import sys
from pathlib import Path

import duckdb
import pytest

from metrics_book import lake
from metrics_book.output.refusal import RefusalError

MART = f"{lake.ALIAS}.{lake.SCHEMA}.fct_x"


def test_the_pinned_extension_is_built_for_the_installed_duckdb() -> None:
    # sync_assets keeps the pins equal to the jobs image's (init/test_assets.py).
    assert json.loads(lake.PINS.read_text())["duckdb_version"] == duckdb.__version__


def test_a_lake_is_made_with_the_runner_s_options_and_its_marts_schema(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "lake"
    lake.prepare(folder)
    lake.prepare(folder)  # a second build reuses it
    with lake.connect(folder, read_only=True) as connection:
        options = dict(
            connection.execute(
                "select option_name, value from "
                f"ducklake_options('{lake.ALIAS}') where scope = 'GLOBAL'"
            ).fetchall()
        )
        schemas = connection.execute(
            "select schema_name from information_schema.schemata "
            f"where catalog_name = '{lake.ALIAS}'"
        ).fetchall()
    for name, value in lake.SET_AT_CREATION:
        if isinstance(value, str | bool):
            assert options[name] == str(value).lower(), name
        else:
            assert float(options[name]) == value, name
    assert (lake.SCHEMA,) in schemas


def test_maintenance_merges_a_mart_s_small_files_into_one(tmp_path: Path) -> None:
    folder = tmp_path / "lake"
    lake.prepare(folder)
    with lake.connect(folder) as connection:
        connection.execute(f"create table {MART} as select 1 as i")
        for i in range(2, 6):
            connection.execute(f"insert into {MART} select {i}")
    assert len(lake.mart_files(folder)["fct_x"]) == 5

    # The dev build runs it as a command, after dbt.
    subprocess.run(
        [sys.executable, "-m", "metrics_book.lake", "maintain", str(folder)],
        check=True,
    )
    (merged,) = lake.mart_files(folder)["fct_x"]
    assert merged.is_relative_to(lake.data_of(folder))
    with lake.connect(folder, read_only=True) as connection:
        rows = connection.execute(f"select sum(i) from {MART}").fetchone()
    assert rows == (15,)


def test_a_copied_lake_reads_and_writes_its_own_files(tmp_path: Path) -> None:
    source = tmp_path / "a/lake"
    lake.prepare(source)
    with lake.connect(source) as connection:
        connection.execute(f"create table {MART} as select 1 as i")
    target = tmp_path / "b/lake"
    target.parent.mkdir()
    lake.copy(source, target)
    with lake.connect(target, moved=True) as connection:
        connection.execute(f"insert into {MART} select 2")
    assert all(path.is_relative_to(target) for path in lake.mart_files(target)["fct_x"])
    with lake.connect(source, read_only=True) as connection:
        assert connection.execute(f"select count(*) from {MART}").fetchone() == (1,)


def test_copying_a_lake_refuses_a_link(tmp_path: Path) -> None:
    source = tmp_path / "lake"
    lake.prepare(source)
    outside = tmp_path / "secret.txt"
    outside.write_text("not the lake's")
    (lake.data_of(source) / "linked.parquet").symlink_to(outside)
    with pytest.raises(ValueError):
        lake.copy(source, tmp_path / "copy")
    assert not (tmp_path / "copy" / "data" / "linked.parquet").exists()


def test_an_extension_other_than_the_pinned_build_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with duckdb.connect(config=dict(lake.CLOSED)) as connection:
        (platform,) = connection.execute("pragma platform").fetchone() or ("",)
    if platform not in json.loads(lake.PINS.read_text())["platforms"]:
        pytest.fail(f"no ducklake pin for this platform, {platform}")
    folder = tmp_path / "extensions"
    installed = (
        folder / f"v{duckdb.__version__}" / platform / "ducklake.duckdb_extension"
    )
    installed.parent.mkdir(parents=True)
    installed.write_bytes(b"not the pinned build")
    monkeypatch.setenv(lake.EXTENSION_DIRECTORY_SETTING, str(folder))
    with pytest.raises(RefusalError) as refused:
        lake.extension_directory()
    assert refused.value.refusals[0].code == "marts.extension_unpinned"

    # A configured folder without it is refused too: nothing is fetched.
    monkeypatch.setenv(lake.EXTENSION_DIRECTORY_SETTING, str(tmp_path / "empty"))
    with pytest.raises(RefusalError) as refused:
        lake.extension_directory()
    assert refused.value.refusals[0].field == lake.EXTENSION_DIRECTORY_SETTING
    assert not (tmp_path / "empty").exists()
