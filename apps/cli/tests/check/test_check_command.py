import json
import re
import time

import pytest
from cli_support import FakeRunner, Repository
from typer.testing import CliRunner

from metrics_book.checks.registry import Outcome
from metrics_book.checks.tools import CONFIG
from metrics_book.cli import app
from metrics_book.commands import check as check_command


@pytest.fixture(autouse=True)
def fake_in_place(
    fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch, repository: Repository
) -> None:
    (repository.root / "node_modules").mkdir()
    (repository.root / "apps/api/node_modules").mkdir(parents=True)
    monkeypatch.setattr(check_command, "runner", fake_runner)


@pytest.fixture
def python_change(repository: Repository) -> Repository:
    repository.git("switch", "--quiet", "--create", "task")
    repository.write("apps/cli/pyproject.toml")
    repository.write("apps/cli/src/metrics_book/new.py", "x = 1\n")
    repository.commit("a python change")
    return repository


def test_a_passing_run_prints_one_line_per_check_and_exits_zero(
    python_change: Repository,
) -> None:
    result = CliRunner().invoke(app, ["check", "--area"])

    finished, table = result.stdout.strip().split("\n\n")
    lines = finished.splitlines()
    assert result.exit_code == 0
    assert {line.split(": ")[0] for line in lines} >= {
        "ruff_check",
        "ruff_format",
        "mypy apps/cli",
        "pytest apps/cli",
    }
    assert all(re.fullmatch(r".+: pass  python  \d+\.\ds", line) for line in lines)
    # Then one table row per check, and a line that adds them up.
    header, *rows, total = table.splitlines()
    assert header.split() == [
        "check",
        "status",
        "passed",
        "failed",
        "errors",
        "skipped",
        "time",
    ]
    # Results print as they finish; the table is in plan order.
    assert sorted(row.split("  ")[0] for row in rows) == sorted(
        line.split(": ")[0] for line in lines
    )
    assert re.fullmatch(rf"{len(lines)} checks: {len(lines)} passed; \d+\.\ds", total)
    # Without a terminal, each start is a plain line on stderr.
    assert {
        line.split("] start ")[1]
        for line in result.stderr.splitlines()
        if "] start " in line
    } == {line.split(": ")[0] for line in lines}


def test_a_failing_check_exits_non_zero_and_shows_its_output(
    python_change: Repository, fake_runner: FakeRunner
) -> None:
    fake_runner.failing.add("mypy")

    result = CliRunner().invoke(app, ["check", "--area"])

    assert result.exit_code == 1
    assert "mypy apps/cli: FAIL" in result.stdout
    assert "    second line" in result.stdout
    assert "ruff_check: pass" in result.stdout


def test_json_is_the_only_thing_on_stdout_and_has_the_documented_shape(
    python_change: Repository, fake_runner: FakeRunner
) -> None:
    fake_runner.failing.add("ruff")

    result = CliRunner().invoke(app, ["check", "--area", "--jobs", "2", "--json"])

    document = json.loads(result.stdout)
    by_name = {entry["name"]: entry for entry in document["checks"]}
    assert document["budget"] == 2
    assert document["critical_path"] in by_name
    assert all(entry["started_ms"] >= 0 for entry in by_name.values())
    assert isinstance(document["duration_ms"], int) and document["duration_ms"] >= 0
    # The fake runner writes no junit, so no check counted tests.
    assert document["test_counts"] is None
    assert all("test_counts" not in entry for entry in by_name.values())
    assert (result.exit_code, document["passed"], document["ok"]) == (1, False, False)
    assert all(
        set(entry)
        >= {"name", "area", "passed", "duration_ms", "output_tail"}
        | {"code", "field", "value", "rule", "suggestion"}
        for entry in by_name.values()
    )
    assert {refusal["field"] for refusal in document["refusals"]} >= {
        "python/ruff_check"
    }
    assert by_name["ruff_check"]["passed"] is False
    assert by_name["ruff_check"]["output_tail"] == "first line\nsecond line"
    assert by_name["pytest apps/cli"]["passed"] is True
    assert isinstance(by_name["pytest apps/cli"]["duration_ms"], int)


def test_the_checks_run_from_the_repository_root_whatever_the_working_directory(
    python_change: Repository, fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(python_change.root / "apps" / "cli")

    CliRunner().invoke(app, ["check"])

    assert {path.resolve() for path in fake_runner.directories} == {
        python_change.root.resolve()
    }


def test_no_change_means_nothing_to_run_and_a_pass(repository: Repository) -> None:
    result = CliRunner().invoke(app, ["check", "--json"])

    assert result.exit_code == 0
    document = json.loads(result.stdout)
    assert (document["passed"], document["checks"]) == (True, [])


def test_staged_looks_only_at_the_index(repository: Repository) -> None:
    repository.write("staged.yml")
    repository.git("add", "staged.yml")
    repository.write("loose.py")

    result = CliRunner().invoke(app, ["check", "--staged", "--json"])

    names = {entry["name"] for entry in json.loads(result.stdout)["checks"]}
    assert names == {"yamllint"}


def test_all_runs_every_area_and_the_scanners(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    repository.write("apps/cli/pyproject.toml")
    repository.write("apps/cli/src/metrics_book/new.py", "x = 1\n")
    repository.write(".github/workflows/ci.yml")
    repository.commit("files")

    result = CliRunner().invoke(app, ["check", "--all", "--json"])

    areas = {entry["area"] for entry in json.loads(result.stdout)["checks"]}
    assert {"python", "scanners"} <= areas
    assert [
        "zizmor",
        "--config",
        str(CONFIG / "zizmor.yml"),
        "--strict-collection",
        "--no-ignores",
        "--",
        ".github/workflows/ci.yml",
    ] in fake_runner.calls


def test_all_leaves_zizmor_out_of_a_repository_without_workflows(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--all", "--json"])

    names = {entry["name"] for entry in json.loads(result.stdout)["checks"]}
    assert "zizmor" not in names
    assert "gitleaks_history" in names


def test_staged_and_all_together_are_refused(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--staged", "--all"])

    assert result.exit_code == 2
    assert "--staged and --all" in result.stderr
    assert fake_runner.calls == []


def test_outside_a_repository_it_says_so_as_a_refusal_and_exits_2(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path_factory.mktemp("nowhere"))

    result = CliRunner().invoke(app, ["check", "--json"])

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"]) == (2, "repository.not_found")
    assert "rev-parse --show-toplevel failed" in refusal["rule"]


def test_deadline_json_carries_the_measured_seconds_and_rule(
    python_change: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    def slow(argv: object, cwd: object) -> Outcome:
        time.sleep(0.02)
        return Outcome(0, "late")

    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "0.01")
    monkeypatch.setattr(check_command, "runner", slow)
    result = CliRunner().invoke(app, ["check", "--json"])
    document = json.loads(result.stdout)
    assert result.exit_code == 1
    assert all(each["code"] == "check.deadline" for each in document["checks"])
    assert all(
        each["value"] >= 0.01 and "seconds" in each["rule"]
        for each in document["refusals"]
    )
