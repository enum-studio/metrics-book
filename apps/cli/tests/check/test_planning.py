"""Answers remembered while mb check plans are the disk's answers for that plan."""

import os
from pathlib import Path

import pytest

from metrics_book.checks.files import project_root, within
from metrics_book.checks.planning import planning


def test_a_plan_remembers_and_the_next_plan_asks_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    file = Path("project/models/orders.sql")
    file.parent.mkdir(parents=True)
    with planning():
        assert project_root(file) is None
        Path("project/stack.yml").write_text("warehouse: {type: duckdb}\n")
        # Within one plan the first answer stands, inner plans included.
        with planning():
            assert project_root(file) is None
    # Outside a plan, and in the next one, the disk is asked again.
    assert project_root(file) == Path("project")
    with planning():
        assert project_root(file) == Path("project")


def test_a_relative_path_is_answered_for_the_current_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    for name in ("first", "second"):
        (tmp_path / name / "models").mkdir(parents=True)
    (tmp_path / "second/stack.yml").write_text("warehouse: {type: duckdb}\n")
    file = Path("models/orders.sql")
    with planning():
        os.chdir(tmp_path / "first")
        assert project_root(file) is None
        os.chdir(tmp_path / "second")
        assert project_root(file) == Path()


@pytest.mark.parametrize(
    ("path", "folders", "expected"),
    [
        ("apps/site/src/page.astro", ["apps/site"], True),
        ("apps/site", ["apps/site"], True),
        ("apps/sites/page.astro", ["apps/site"], False),
        ("README.md", ["apps/docs", "README.md"], True),
        ("apps", ["apps/site"], False),
        ("/srv/apps/site/page.astro", ["apps/site"], False),
    ],
)
def test_within_is_is_relative_to(
    path: str, folders: list[str], expected: bool
) -> None:
    candidates = [Path(each) for each in folders]
    assert within(Path(path), candidates) is expected
    assert any(Path(path).is_relative_to(each) for each in candidates) is expected
