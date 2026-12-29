"""The local lake mb builds marts in: made with the runner's options, kept to
few files, and loaded only from the extension the jobs image pins."""

import json
import re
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


def test_the_sql_names_the_constants_it_writes_as_text() -> None:
    assert (lake.EXTENSION, lake.ALIAS, lake.SCHEMA) == ("ducklake", "lake", "marts")


@pytest.mark.parametrize("alias", ["", "Lake", "1lake", 'lake" (read_only); --', "a b"])
def test_an_alias_that_is_not_a_plain_name_is_refused(
    tmp_path: Path, alias: str
) -> None:
    with (
        duckdb.connect(config=lake.config()) as connection,
        pytest.raises(ValueError, match="plain"),
    ):
        lake.attach(connection, tmp_path / "lake", alias=alias)


def test_a_plain_file_attaches_as_the_lake_by_a_quoted_path(tmp_path: Path) -> None:
    folder = tmp_path / "o'x as y; --"
    folder.mkdir()
    with duckdb.connect(str(folder / lake.PLAIN_FILE)) as plain:
        plain.execute("create table one as select 1 as a")
    with duckdb.connect() as connection:
        lake.attach_plain(connection, folder / lake.PLAIN_FILE, read_only=True)
        assert connection.execute("select a from lake.one").fetchall() == [(1,)]
        with pytest.raises(duckdb.Error, match="read-only"):
            connection.execute("create table lake.two as select 1")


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


def test_a_cli_lake_records_the_data_path_the_runner_publishes(
    tmp_path: Path,
) -> None:
    # The runner's publish refuses a catalog whose data_path is not exactly
    # its LakeSettings.data_path: the data folder, absolute, with a slash.
    made = tmp_path / "made" / "lake"
    lake.prepare(made)
    built = tmp_path / "built" / "build.duckdb"
    target = lake.profile_target(built)
    attach = target["attach"]
    assert isinstance(attach, list)
    options = attach[0]["options"]
    assert options["data_path"] == f"{lake.data_of(lake.folder_of(built))}/"
    lake.data_of(lake.folder_of(built)).mkdir(parents=True)
    with duckdb.connect(config=lake.config()) as connection:
        connection.execute(f"load {lake.EXTENSION}")
        connection.execute(
            f"attach '{attach[0]['path']}' as {lake.ALIAS} "
            f"(data_path '{options['data_path']}')"
        )
    for folder in (made, lake.folder_of(built)):
        with lake.connect(folder, read_only=True) as connection:
            recorded = connection.execute(
                f"select value from __ducklake_metadata_{lake.ALIAS}.ducklake_metadata "
                "where key = 'data_path'"
            ).fetchone()
        assert recorded == (f"{lake.data_of(folder)}/",)
        assert recorded[0] == lake.data_path(folder)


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


def test_maintenance_leaves_a_file_over_the_threshold_unmerged(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "lake"
    lake.prepare(folder)
    with lake.connect(folder) as connection:
        connection.execute(
            f"create table {MART} as "
            "select i, md5(i::varchar) as s from range(100000) as t(i)"
        )
        for i in range(3):
            connection.execute(f"insert into {MART} select {i}, 'x'")
    files = lake.mart_files(folder)["fct_x"]
    large = max(files, key=lambda path: path.stat().st_size)

    # A CHECKPOINT would merge every file; maintenance merges only small ones.
    lake.maintain(folder, small_file_bytes=large.stat().st_size - 1)
    after = lake.mart_files(folder)["fct_x"]
    assert large in after
    assert len(after) == 2
    with lake.connect(folder, read_only=True) as connection:
        assert connection.execute(f"select count(*) from {MART}").fetchone() == (
            100003,
        )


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


def test_copying_a_lake_refuses_a_source_that_is_a_link(tmp_path: Path) -> None:
    real = tmp_path / "real"
    lake.prepare(real)
    (tmp_path / "linked").symlink_to(real, target_is_directory=True)
    with pytest.raises(ValueError):
        lake.copy(tmp_path / "linked", tmp_path / "copy")
    assert not (tmp_path / "copy").exists()


def test_a_file_swapped_for_a_link_after_listing_is_not_followed(
    tmp_path: Path,
) -> None:
    outside = tmp_path / "secret.txt"
    outside.write_text("not the lake's")
    listed = tmp_path / "listed.parquet"
    listed.symlink_to(outside)
    with pytest.raises(OSError):
        lake._copy_file(listed, tmp_path / "copied.parquet")
    assert not (tmp_path / "copied.parquet").exists()


def test_the_lake_s_connections_refuse_community_extensions() -> None:
    assert lake.CLOSED["allow_community_extensions"] is False
    with duckdb.connect(config=dict(lake.CLOSED)) as connection:
        assert connection.execute(
            "select current_setting('allow_community_extensions')"
        ).fetchone() == (False,)


def test_a_platform_without_a_pin_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pins = json.loads(lake.PINS.read_text())
    pins["platforms"] = {"linux_amd64": pins["platforms"]["linux_amd64"]}
    edited = tmp_path / "pins.json"
    edited.write_text(json.dumps(pins))
    monkeypatch.setattr(lake, "PINS", edited)
    monkeypatch.setenv(lake.EXTENSION_DIRECTORY_SETTING, str(tmp_path / "ext"))
    with duckdb.connect(config=dict(lake.CLOSED)) as connection:
        (platform,) = connection.execute("pragma platform").fetchone() or ("",)
    if platform == "linux_amd64":
        pins["platforms"] = {"linux_arm64": {"sha256": "0" * 64}}
        edited.write_text(json.dumps(pins))
    with pytest.raises(RefusalError) as refused:
        lake.extension_directory()
    (refusal,) = refused.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "marts.extension_unpinned",
        "platform",
        platform,
    )
    assert refusal.suggestion


def test_an_install_that_fails_is_refused_not_raised(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(lake.EXTENSION_DIRECTORY_SETTING, raising=False)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))

    class Offline:
        def __init__(self, real: object) -> None:
            self.real = real

        def __enter__(self) -> "Offline":
            return self

        def __exit__(self, *_: object) -> None:
            pass

        def execute(self, sql: str, *_: object) -> object:
            if sql.startswith("install"):
                raise duckdb.IOException("Failed to download extension: offline")
            return self.real.execute(sql)  # type: ignore[attr-defined]

    real_connect = duckdb.connect
    monkeypatch.setattr(
        duckdb,
        "connect",
        lambda *given, **kwargs: Offline(real_connect(*given, **kwargs)),
    )
    with pytest.raises(RefusalError) as refused:
        lake.extension_directory()
    (refusal,) = refused.value.refusals
    assert (refusal.code, refusal.field) == ("marts.extension_unpinned", "install")
    assert "offline" in str(refusal.value)
    assert refusal.suggestion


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


def test_the_eval_image_bakes_the_pinned_ducklake_builds() -> None:
    # The eval image hard-codes the digests; they must be the jobs image's pins.
    dockerfile = (
        Path(__file__).resolve().parents[4] / "stack/agent_evals/Dockerfile"
    ).read_text()
    pins = json.loads(lake.PINS.read_text())
    for arch in ("amd64", "arm64"):
        pinned = pins["platforms"][f"linux_{arch}"]
        archive = re.search(
            r"ADD --checksum=sha256:(\w+) [^\n]*\\\n\s*https://extensions\.duckdb\.org/"
            rf"v([\d.]+)/linux_{arch}/ducklake\.duckdb_extension\.gz",
            dockerfile,
        )
        assert archive is not None, arch
        assert archive.groups() == (pinned["gz_sha256"], pins["duckdb_version"])
        unpacked = re.search(rf"\b{arch}\) sum=(\w+) ;;", dockerfile)
        assert unpacked is not None, arch
        assert unpacked.group(1) == pinned["sha256"], arch
