"""The unit_imports check: which changes plan it, and what it runs."""

from pathlib import Path

import pytest

from metrics_book.checks.light import AREA_TESTS
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.unit_imports import SCRIPT

ROOT = Path(__file__).resolve().parents[4]


def planned(path: str) -> set[str]:
    return {check.name for check in checks_for([Path(path)], all=False)}


@pytest.mark.parametrize(
    "path",
    [
        "apps/api/src/services/delivery-configuration.ts",
        "apps/api/test/unit-files.json",
        "apps/api/test/unit-project.ts",
    ],
)
def test_a_change_to_what_a_unit_file_can_reach_plans_it(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    # Not one of the area's tests, so the commit hook runs it.
    assert "unit_imports" in planned(path) - AREA_TESTS
    assert (ROOT / path).is_file()


def test_other_changes_leave_it_out(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    assert "unit_imports" not in planned("apps/web/src/main.tsx")


def test_it_asks_the_guard_without_services(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    paths = [Path("apps/api/test/unit-files.json")]
    [check] = [
        each for each in checks_for(paths, all=False) if each.name == "unit_imports"
    ]
    [invocation] = invocations(check, paths)
    assert invocation.argv[-1] == SCRIPT.as_posix()
    assert not invocation.services and not invocation.needs_docker
    assert "assertUnitImports(UNIT)" in (ROOT / "apps/api" / SCRIPT).read_text()
