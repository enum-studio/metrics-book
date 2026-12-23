import operator
from collections.abc import Iterator
from pathlib import Path

import pytest

from metrics_book.project import ProjectError
from metrics_book.project import warehouse_traits as module

VALID = "bigquery: {fixed_environment_names: [], dbt_secret_names: [NAME]}"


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
        "bigquery: []",
        VALID.replace("[NAME]", "NAME"),
        VALID.replace("[NAME]", "[]"),
        VALID.replace("[NAME]", "[1]"),
        VALID.replace("[NAME]", "null"),
        VALID.replace("fixed_environment_names: []", "fixed_environment_names: NAME"),
        VALID.replace("fixed_environment_names: []", "fixed_environment_names: [1]"),
        VALID.replace("fixed_environment_names: [], ", ""),
        VALID.replace("{fixed", "{extra: [], fixed"),
        VALID.replace("{fixed", "{gateway: true, fixed"),
        VALID.replace("{fixed", "{local_file: false, local_file: true, fixed"),
        VALID + "\n" + VALID,
        VALID.replace("{fixed", "{local_file: 1, fixed"),
        VALID.replace("{fixed", "{local_file: false, fixed").replace("[NAME]", "[]"),
    ],
)
def test_invalid_trait_shapes_fail_closed(traits_file: Path, text: str) -> None:
    traits_file.write_text(text)
    with pytest.raises(ProjectError, match=r"warehouse_traits\.yml"):
        module.warehouse_traits()


@pytest.mark.parametrize("warehouse", ["bigquery", "snowflake", "future"])
def test_empty_fixed_names_are_allowed(traits_file: Path, warehouse: str) -> None:
    traits_file.write_text(VALID.replace("bigquery", warehouse))
    assert module.warehouse_traits()[warehouse].fixed_environment_names == ()


def test_traits_are_read_only() -> None:
    traits = module.warehouse_traits()
    name = next(iter(traits))
    with pytest.raises(TypeError):
        operator.setitem(traits, name, traits[name])
    with pytest.raises(TypeError):
        operator.delitem(traits, name)


def test_only_a_local_file_warehouse_may_have_no_dbt_secret(traits_file: Path) -> None:
    traits_file.write_text(
        VALID.replace("{fixed", "{local_file: true, fixed").replace("[NAME]", "[]")
    )
    assert module.warehouse_traits()["bigquery"].dbt_secret_names == ()


def test_only_duckdb_keeps_a_raw_lake() -> None:
    assert module.warehouse_keeps_raw_lake("duckdb")
    for warehouse in ("bigquery", "snowflake", "unknown"):
        assert not module.warehouse_keeps_raw_lake(warehouse)
