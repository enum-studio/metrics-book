"""The transform fixture's macros are the files mb init writes, linked and not
copied, so a change to a shipped macro reaches every runner test that builds the
fixture."""

from pathlib import Path

import pytest

from metrics_book.assets import ASSETS

MACROS = Path(__file__).parent / "fixtures/transform/macros"


@pytest.mark.parametrize("name", ["generate_schema_name.sql", "profiling.sql"])
def test_the_fixture_macro_is_the_shipped_asset(name: str) -> None:
    macro = MACROS / name
    assert macro.is_symlink(), f"{macro} must link to the shipped asset"
    assert macro.resolve() == (ASSETS / "project" / name).resolve()


def test_the_fixture_has_no_macro_of_its_own() -> None:
    assert sorted(path.name for path in MACROS.iterdir()) == [
        "generate_schema_name.sql",
        "profiling.sql",
    ]
