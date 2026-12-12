from collections.abc import Iterator
from pathlib import Path

import pytest

from metrics_book.dbt_rules import adapter_traits as module
from metrics_book.project import ProjectError


@pytest.fixture
def traits_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    monkeypatch.setattr(module, "files", lambda _: tmp_path)
    module.adapter_traits.cache_clear()
    try:
        yield tmp_path / module.FILE
    finally:
        module.adapter_traits.cache_clear()


def test_only_duckdb_builds_marts_into_the_lake() -> None:
    assert module.lake_marts("duckdb")
    for adapter in ("postgres", "bigquery", "snowflake", "future", None, 1):
        assert not module.lake_marts(adapter)


@pytest.mark.parametrize(
    "text",
    [
        "[]",
        "null",
        "{}",
        "duckdb: []",
        "duckdb: {}",
        "duckdb: {lake_marts: 1}",
        "duckdb: {lake_marts: true, extra: true}",
    ],
)
def test_invalid_traits_fail_closed(traits_file: Path, text: str) -> None:
    traits_file.write_text(text)
    with pytest.raises(ProjectError, match=r"adapter_traits\.yml"):
        module.adapter_traits()
