"""Select real source security tests only where those sources are available."""

import subprocess
from pathlib import Path

import pytest

from metrics_book.checks.registry import checks_for, invocations

ROOT = Path(__file__).resolve().parents[4]
SOURCE_TESTS = Path("stack/monitoring/tests")
INTEGRATION = SOURCE_TESTS / "test_monitoring_end_to_end.py"


@pytest.mark.parametrize(
    "path",
    [
        "apps/cli/src/metrics_book/assets/definition_paths.json",
        "apps/api/src/services/definition-paths.json",
    ],
)
def test_definition_paths_select_asset_sync(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    assert "monitoring_assets" in {
        check.name for check in checks_for([Path(path)], all=False)
    }


def selected(paths: list[Path], *, all: bool = True) -> list[tuple[str, ...]]:
    return [
        invocation.argv
        for check in checks_for(paths, all=all)
        if check.name == "monitoring_tests"
        for invocation in invocations(check, paths)
    ]


def test_core_all_check_selects_monitoring_security_tests(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    commands = selected([Path("stack/compose.yml")])
    assert len(commands) == 1
    command = commands[0]
    assert "pytest" in command and str(SOURCE_TESTS) in command
    assert f"--ignore={INTEGRATION}" in command
    security = sorted(SOURCE_TESTS.glob("*_security_test.py"))
    assert security
    collected = subprocess.run(
        [*command, "--collect-only"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert collected.returncode == 0, collected.stdout + collected.stderr
    assert all(path.as_posix() + "::" in collected.stdout for path in security)
    assert INTEGRATION.name not in collected.stdout
    monkeypatch.chdir(tmp_path)
    assert selected([Path("stack/compose.yml")]) == []


@pytest.mark.parametrize(
    "path",
    [
        "stack/monitoring/alerts.yml",
        "stack/compose.yml",
        "apps/cli/src/metrics_book/checks/monitoring.py",
        "apps/cli/src/metrics_book/monitoring_config.py",
        "apps/cli/src/metrics_book/dev/stack.py",
        "apps/cli/tests/check/test_monitoring_registration.py",
    ],
)
def test_monitoring_selection_requires_all_and_relevant_paths(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    assert selected([Path(path)])
    assert selected([Path(path)], all=False) == []
    assert selected([Path("docs/unrelated.md")]) == []


def test_project_with_a_stack_folder_cannot_select_core_tests(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / SOURCE_TESTS).mkdir(parents=True)
    monkeypatch.chdir(tmp_path)
    assert selected([SOURCE_TESTS / "test_monitoring_config.py"]) == []
