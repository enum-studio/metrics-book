import json
from pathlib import Path

import pytest
import testkit
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks.registry import Check, register
from metrics_book.checks.runner import CheckResult
from metrics_book.cli import app
from metrics_book.commands import check as check_command

LEDGER = Path("docs/build/check-durations.json")


@pytest.mark.parametrize("release", [False, True])
@pytest.mark.parametrize("end_to_end", [False, True])
def test_agent_evals_are_explicitly_release_only(
    repository: Repository,
    completed: list[CheckResult],
    monkeypatch: pytest.MonkeyPatch,
    release: bool,
    end_to_end: bool,
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all" if release else "")
    register(Check("pytest_agent_evals", "test", ("pytest", "-q"), lambda _: True))
    repository.write("stack/e2e/test_example.py", "")
    repository.write(
        "stack/e2e/e2e_selection.py",
        "GROUP_SECONDS = {'main_duckdb': 845}\nOWN_CASE_MODULES = ()\n"
        "GROUP_STACKS = {'main_duckdb': None}\n",
    )
    flags = ["--e2e"] if end_to_end else []
    result = CliRunner().invoke(app, ["check", "--all", "--dry-run", "--json", *flags])
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert ("pytest_agent_evals" in {p["name"] for p in document["planned"]}) is release
    omitted = document.get("left_out_by_design", [])
    if release:
        assert omitted == []
    else:
        assert omitted == [
            {
                "name": "pytest_agent_evals",
                "code": "check.release_only",
                "reason": "runs on release runs only (Martin, 23 November 2026)",
                "suggestion": "Set MB_TEST_ROTATION=all to run it, as a release does",
            }
        ]


@pytest.mark.parametrize("passed", [False, True])
def test_release_only_reporting_does_not_affect_results(
    completed: list[CheckResult], monkeypatch: pytest.MonkeyPatch, passed: bool
) -> None:
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    register(Check("pytest_agent_evals", "test", ("pytest", "-q"), lambda _: True))
    completed.append(CheckResult("known", "test", passed, 1, "", int(not passed)))
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    document = json.loads(result.stdout)
    assert document["left_out_by_design"][0]["code"] == "check.release_only"
    assert document["not_run"] == []
    assert result.exit_code == int(not passed)
    plain = CliRunner().invoke(app, ["check", "--all"])
    assert "pytest_agent_evals: runs on release runs only" in plain.output
    dry = CliRunner().invoke(app, ["check", "--all", "--dry-run"])
    assert "pytest_agent_evals: runs on release runs only" in dry.output


def test_release_eval_ledger_entry_is_not_stale(
    repository: Repository,
    completed: list[CheckResult],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    register(Check("pytest_agent_evals", "test", ("pytest", "-q"), lambda _: True))
    repository.write(LEDGER.as_posix(), '{"known":10,"pytest_agent_evals":680}')
    result = CliRunner().invoke(app, ["check", "--all", "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["duration_warnings"] == []


@pytest.fixture
def completed(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> list[CheckResult]:
    repository.write(LEDGER.as_posix(), json.dumps({"known": 10}))
    register(Check("known", "test", ("true",), lambda _: True, required=True))
    results: list[CheckResult] = []

    def run(*args: object, **kwargs: object) -> list[CheckResult]:
        return results

    monkeypatch.setattr(check_command, "run_planned", run)
    return results


@pytest.mark.parametrize("duration_ms", [14999, 15000, 15001])
@pytest.mark.parametrize("passed", [True, False])
def test_all_warns_only_more_than_half_over_without_changing_exit_status(
    completed: list[CheckResult], duration_ms: int, passed: bool
) -> None:
    completed.append(
        CheckResult("known", "test", passed, duration_ms, "", int(not passed))
    )
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1", "--json"])
    document = json.loads(result.stdout)

    assert result.exit_code == int(not passed), result.output
    assert document["ok"] is passed
    assert document["passed"] is passed
    warnings = document["duration_warnings"]
    assert len(warnings) == int(duration_ms > 15000)
    if warnings:
        assert warnings[0]["code"] == "check.duration_exceeded"
        assert warnings[0]["name"] == "known"
        assert warnings[0]["measured_seconds"] == 15.001
        assert warnings[0]["expected_seconds"] == 10
        assert "known" in warnings[0]["suggestion"]
        assert str(LEDGER) in warnings[0]["suggestion"]


def test_missing_check_warns_once_with_measurement_and_no_expected_duration(
    completed: list[CheckResult],
) -> None:
    completed.extend([CheckResult("new", "test", True, 2400, "", 0)] * 2)
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1", "--json"])
    document = json.loads(result.stdout)

    assert result.exit_code == 0, result.output
    (warning,) = document["duration_warnings"]
    assert warning["code"] == "check.duration_missing"
    assert warning["name"] == "new"
    assert warning["measured_seconds"] == 2.4
    assert warning["expected_seconds"] is None
    assert "new" in warning["message"]
    assert "new" in warning["suggestion"]
    assert str(LEDGER) in warning["suggestion"]


def test_plain_output_names_each_warning_and_both_durations(
    completed: list[CheckResult],
) -> None:
    completed.extend(
        [
            CheckResult("known", "test", True, 15001, "", 0),
            CheckResult("new", "test", True, 2400, "", 0),
        ]
    )
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1"])
    assert result.exit_code == 0, result.output
    assert "warning: known took 15.001s; expected 10s" in result.output
    assert "warning: new took 2.4s; no expected duration" in result.output


def test_fractional_seconds_at_exact_boundary_do_not_warn(
    repository: Repository, completed: list[CheckResult]
) -> None:
    (repository.root / LEDGER).write_text('{"known": 0.018}')
    completed.append(CheckResult("known", "test", True, 27, "", 0))
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["duration_warnings"] == []


@pytest.mark.parametrize("flags", [[], ["--area"]])
def test_other_modes_do_not_compare_durations(
    repository: Repository, completed: list[CheckResult], flags: list[str]
) -> None:
    (repository.root / LEDGER).write_text("invalid json")
    completed.append(CheckResult("known", "test", True, 999999, "", 0))
    result = CliRunner().invoke(app, ["check", *flags, "--jobs", "1", "--json"])
    assert result.exit_code == 0, result.output
    assert "duration_warnings" not in json.loads(result.stdout)


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        "[1]",
        '{"a":"ten"}',
        '{"a":0}',
        '{"a":-1}',
        '{"a":true}',
        '{"a":NaN}',
        '{"a":Infinity}',
        b'{"a":"\xff"}',
    ],
)
@pytest.mark.parametrize("flags", [[], ["--dry-run"]])
def test_invalid_ledger_refuses_before_planning(
    repository: Repository,
    completed: list[CheckResult],
    monkeypatch: pytest.MonkeyPatch,
    raw: str | bytes,
    flags: list[str],
) -> None:
    ledger = repository.root / LEDGER
    ledger.write_bytes(raw if isinstance(raw, bytes) else raw.encode())

    def no_planning(*args: object, **kwargs: object) -> None:
        pytest.fail("Invalid ledger reached check planning")

    monkeypatch.setattr(check_command, "checks_for", no_planning)
    result = CliRunner().invoke(
        app, ["check", "--all", "--jobs", "1", "--json", *flags]
    )
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "check.duration_ledger_invalid"
    assert refusal["field"].startswith(str(LEDGER))
    assert refusal["value"] is not None
    assert "not json" not in refusal["value"]
    assert "positive" in refusal["rule"]
    assert str(LEDGER) in refusal["suggestion"]
    assert not (repository.root / ".metrics_book/state/check").exists()


def test_absent_ledger_disables_comparison(
    repository: Repository,
    completed: list[CheckResult],
) -> None:
    (repository.root / LEDGER).unlink()
    completed.append(CheckResult("new", "test", True, 2400, "", 0))
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1", "--json"])
    assert result.exit_code == 0, result.output
    assert "duration_warnings" not in json.loads(result.stdout)


@pytest.mark.parametrize("ledger_exists", [False, True])
def test_project_does_not_compare_core_durations(
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
    ledger_exists: bool,
    completed: list[CheckResult],
) -> None:
    project = testkit.project(
        tmp_path_factory.mktemp("duration-project"), "duration_project"
    )
    if ledger_exists:
        (project / LEDGER).parent.mkdir(parents=True)
        (project / LEDGER).write_text("not json")
    monkeypatch.chdir(project)
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "1", "--json"])
    assert result.exit_code == 0, result.output
    assert "duration_warnings" not in json.loads(result.stdout)


@pytest.mark.parametrize("flags", [[], ["--dry-run"]])
def test_stale_entries_warn_against_the_full_plan(
    repository: Repository,
    completed: list[CheckResult],
    flags: list[str],
) -> None:
    repository.write("stack/e2e/test_example.py", "")
    repository.write(
        "stack/e2e/e2e_selection.py",
        "GROUP_SECONDS = {'main_duckdb': 845}\nOWN_CASE_MODULES = ()\n"
        "GROUP_STACKS = {'main_duckdb': None}\n",
    )
    (repository.root / LEDGER).write_text(
        '{"known":10,"e2e main_duckdb":20,"retired":3}'
    )
    result = CliRunner().invoke(
        app, ["check", "--all", "--jobs", "1", "--json", *flags]
    )
    assert result.exit_code == 0, result.output
    (warning,) = json.loads(result.stdout)["duration_warnings"]
    assert (warning["code"], warning["name"]) == ("check.duration_stale", "retired")
    assert warning["measured_seconds"] is None
    assert warning["expected_seconds"] == 3
    assert "retired" in warning["suggestion"]


def test_committed_ledger_names_match_the_full_dry_run(
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(repo_root)
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    result = CliRunner().invoke(
        app, ["check", "--all", "--e2e", "--dry-run", "--jobs", "1", "--json"]
    )
    assert result.exit_code == 0, result.output
    planned = {entry["name"] for entry in json.loads(result.stdout)["planned"]}
    assert json.loads((repo_root / LEDGER).read_text()).keys() <= planned


def test_help_explains_the_core_scope_and_ledger_update() -> None:
    result = CliRunner().invoke(app, ["check", "--help"])
    assert "no ledger file means no comparison" in result.stdout
    assert "checks[].name" in result.stdout
    assert "duration_ms" in result.stdout
    assert "1000" in result.stdout
