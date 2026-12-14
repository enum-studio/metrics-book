"""The outbound_calls check: which changes plan it, and what it runs."""

from pathlib import Path

import pytest

from metrics_book.checks.light import AREA_TESTS
from metrics_book.checks.outbound_calls import CONFIG
from metrics_book.checks.registry import checks_for, invocations

ROOT = Path(__file__).resolve().parents[4]
TEST = "src/http/outbound-calls_security_test.ts"


def planned(path: str) -> set[str]:
    return {check.name for check in checks_for([Path(path)], all=False)}


@pytest.mark.parametrize(
    "path",
    [
        "apps/api/src/services/visit-queries.ts",
        "packages/charts/src/page-queries.ts",
        f"apps/api/{TEST}",
        ".semgrep-exceptions.yml",
        ".semgrep/rules/no_fetch_outside_guarded_fetcher.yml",
    ],
)
def test_a_change_to_what_the_scan_reads_plans_it(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    # Not one of the area's tests, so the light set and the commit hook run it.
    assert "outbound_calls" in planned(path) - AREA_TESTS
    assert (ROOT / path).is_file()


def test_other_changes_leave_it_out(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    assert "outbound_calls" not in planned("apps/web/src/main.tsx")


def test_it_runs_the_scan_without_services(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    paths = [Path("packages/charts/src/page-queries.ts")]
    [check] = [
        each for each in checks_for(paths, all=False) if each.name == "outbound_calls"
    ]
    [invocation] = invocations(check, paths)
    assert invocation.argv[-2:] == ("--config", CONFIG.name)
    assert not invocation.services and not invocation.needs_docker
    config = (ROOT / CONFIG).read_text()
    assert TEST in config and "globalSetup" not in config
