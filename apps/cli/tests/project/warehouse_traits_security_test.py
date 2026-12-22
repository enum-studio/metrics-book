import operator
from collections.abc import Iterator
from pathlib import Path

import pytest

from metrics_book.project import ProjectError
from metrics_book.project import warehouse_traits as module

VALID = (
    "postgres: {gateway: false, sync_reader_role: false, railway_target: false, "
    "builds_in_stack: false, fixed_environment_names: [], "
    "dbt_secret_names: [NAME]}"
)


@pytest.fixture
def traits_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    monkeypatch.setattr(module, "files", lambda _: tmp_path)
    module.warehouse_traits.cache_clear()
    try:
        yield tmp_path / "warehouse_traits.yml"
    finally:
        module.warehouse_traits.cache_clear()


@pytest.mark.parametrize(
    "text",
    [
        "[]",
        "null",
        "plain text",
        "{}",
        "postgres: []",
        VALID.replace("false", "1"),
        VALID.replace("railway_target: false", "railway_target: 1"),
        VALID.replace("railway_target: false, ", ""),
        VALID.replace("builds_in_stack: false", "builds_in_stack: 1"),
        VALID.replace("builds_in_stack: false, ", ""),
        VALID.replace("[NAME]", "NAME"),
        VALID.replace("[NAME]", "[]"),
        VALID.replace("[NAME]", "[1]"),
        VALID.replace("[NAME]", "null"),
        VALID.replace("fixed_environment_names: []", "fixed_environment_names: NAME"),
        VALID.replace("fixed_environment_names: []", "fixed_environment_names: [1]"),
        VALID.replace("fixed_environment_names: [], ", ""),
        VALID.replace("gateway: false", "gateway: false, extra: []"),
        VALID.replace("gateway: false", "gateway: false, gateway: true"),
        VALID + "\n" + VALID,
        VALID.replace("gateway: false", "gateway: false, local_file: 1"),
        VALID.replace("gateway: false", "gateway: false, local_file: false").replace(
            "[NAME]", "[]"
        ),
    ],
)
def test_invalid_trait_shapes_fail_closed(traits_file: Path, text: str) -> None:
    traits_file.write_text(text)
    with pytest.raises(ProjectError, match=r"warehouse_traits\.yml"):
        module.warehouse_traits()


@pytest.mark.parametrize("warehouse", ["postgres", "bigquery", "snowflake", "future"])
def test_empty_fixed_names_are_allowed(traits_file: Path, warehouse: str) -> None:
    traits_file.write_text(VALID.replace("postgres", warehouse))
    assert module.warehouse_traits()[warehouse].fixed_environment_names == ()


def test_traits_are_read_only() -> None:
    traits = module.warehouse_traits()
    name = next(iter(traits))
    with pytest.raises(TypeError):
        operator.setitem(traits, name, traits[name])
    with pytest.raises(TypeError):
        operator.delitem(traits, name)


def test_only_postgres_gives_syncs_a_reader_role_of_their_own() -> None:
    assert module.warehouse_has_sync_reader_role("postgres")
    assert not module.warehouse_has_sync_reader_role("duckdb")
    assert not module.warehouse_has_sync_reader_role("unknown")


def test_only_postgres_is_a_railway_target() -> None:
    assert module.warehouse_railway_target("postgres")
    for warehouse in ("duckdb", "bigquery", "snowflake", "unknown"):
        assert not module.warehouse_railway_target(warehouse)


def test_only_postgres_builds_in_the_stacks_postgres() -> None:
    assert module.warehouse_builds_in_stack("postgres")
    for warehouse in ("duckdb", "bigquery", "snowflake", "unknown"):
        assert not module.warehouse_builds_in_stack(warehouse)


def test_only_a_local_file_warehouse_may_have_no_dbt_secret(traits_file: Path) -> None:
    traits_file.write_text(
        VALID.replace("gateway: false", "gateway: false, local_file: true").replace(
            "[NAME]", "[]"
        )
    )
    assert module.warehouse_traits()["postgres"].dbt_secret_names == ()


def test_only_duckdb_keeps_a_raw_lake() -> None:
    assert module.warehouse_keeps_raw_lake("duckdb")
    for warehouse in ("postgres", "bigquery", "snowflake", "unknown"):
        assert not module.warehouse_keeps_raw_lake(warehouse)
