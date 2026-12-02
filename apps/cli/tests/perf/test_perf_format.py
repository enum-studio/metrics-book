import json
import runpy
from collections.abc import Callable
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner, Result

from metrics_book.cli import app
from metrics_book.init import init_project
from metrics_book.output.dry_run import files_under

RULES = ".metrics_book/stack/monitoring/rules.yml"


def test_fmt_check_refuses_a_stale_budget_rule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    monkeypatch.chdir(root)
    runner = CliRunner()
    arguments = ["fmt", "perf/budgets.yml", "--json"]
    first = runner.invoke(app, arguments)
    assert first.exit_code == 0, first.output
    assert (root / RULES).is_file()
    budget_file = root / "perf/budgets.yml"
    budget_file.write_text(
        budget_file.read_text().replace("maximum: 800", "maximum: 801")
    )
    before = {name: path.read_bytes() for name, path in files_under(root).items()}

    check = runner.invoke(app, [*arguments, "--check"])

    assert check.exit_code == 1, check.output
    [formatter] = json.loads(check.stdout)["formatters"]
    assert formatter["name"] == "perf_rules" and not formatter["passed"]
    [finding] = formatter["findings"]
    assert {"code", "field", "value", "rule", "suggestion"} <= finding.keys()
    dry = runner.invoke(app, [*arguments, "--dry-run"])
    document = json.loads(dry.stdout)
    assert dry.exit_code == 0, dry.output
    assert document["changed"] == [
        RULES,
        RULES.replace("/rules.yml", "/runtime/rules.yml"),
    ]
    assert (
        document["diff"].count("--- a/") == 2
    )  # Base and deployed rules share the budget.
    assert '-          maximum: "800"' in document["diff"]
    assert '+          maximum: "801"' in document["diff"]
    assert before == {
        name: path.read_bytes() for name, path in files_under(root).items()
    }
    written = runner.invoke(app, arguments)
    assert written.exit_code == 0, written.output
    assert json.loads(written.stdout)["changed"] == [
        RULES,
        RULES.replace("/rules.yml", "/runtime/rules.yml"),
    ]
    assert runner.invoke(app, [*arguments, "--check"]).exit_code == 0


def test_core_and_project_rules_follow_their_own_limits_atomically(
    tmp_path: Path,
) -> None:
    import yaml

    from metrics_book.perf.format import format_rules

    example = tmp_path / "examples/ecommerce"
    testkit.project(example, "ecommerce")
    # Isolate the directory checked for leaked formatter temporary files.
    (example / RULES).parent.rename(example / ".metrics_book/monitoring_fixture")
    core_rules, changed = format_rules(tmp_path, write=True)
    assert changed and core_rules == tmp_path / "stack/monitoring/rules.yml"
    project_rules, changed = format_rules(example, write=True)
    assert changed and project_rules == example / RULES
    assert project_rules.stat().st_mode & 0o777 == 0o644
    original = project_rules.read_bytes()
    assert core_rules.read_bytes() == original
    budget = example / "perf/budgets.yml"
    budget.write_text(budget.read_text().replace("maximum: 800", "maximum: 801"))
    with project_rules.open("rb") as opened:
        assert format_rules(example, write=False) == (project_rules, True)
        assert project_rules.read_bytes() == original
        assert format_rules(example, write=True) == (project_rules, True)
        assert opened.read() == original
    assert core_rules.read_bytes() == original
    assert format_rules(example, write=False) == (project_rules, False)
    budget.unlink()
    format_rules(example, write=True)
    assert yaml.safe_load(project_rules.read_text()) == {
        "groups": [{"name": "metrics_book_budgets", "rules": []}]
    }
    # Static assets were moved above; formatting recreates only derived outputs.
    assert {path.name for path in project_rules.parent.iterdir()} == {
        project_rules.name,
        "runtime",
    }


def test_perf_check_is_discovered_for_missing_or_stale_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.registry import checks_for, invocations
    from metrics_book.checks.runner import subprocess_runner
    from metrics_book.perf.format import format_rules

    testkit.project(tmp_path / "acme", "acme")
    root = tmp_path / "acme"
    (root / RULES).unlink()
    monkeypatch.chdir(root)
    paths = [Path("stack.yml")]
    [check] = [
        check for check in checks_for(paths, all=False) if check.name == "perf_rules"
    ]
    [invocation] = invocations(check, paths)
    assert subprocess_runner(invocation.argv, root).exit_code == 1
    format_rules(root, write=True)
    assert subprocess_runner(invocation.argv, root).exit_code == 0
    (root / "perf/budgets.yml").unlink()
    assert subprocess_runner(invocation.argv, root).exit_code == 1
    format_rules(root, write=True)
    assert subprocess_runner(invocation.argv, root).exit_code == 0


def test_invalid_budgets_leave_existing_rules_untouched(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    root = tmp_path / "acme"
    monkeypatch.chdir(root)
    rules = root / RULES
    rules.parent.mkdir(parents=True, exist_ok=True)
    rules.write_text("keep existing rules\n")
    budget = root / "perf/budgets.yml"
    budget.write_text(budget.read_text().replace("maximum: 800", "maximum: true"))
    result = CliRunner().invoke(app, ["fmt", "perf/budgets.yml", "--json"])
    assert result.exit_code == 1, result.output
    assert "maximum" in result.stdout
    assert rules.read_text() == "keep existing rules\n"


def test_static_refresh_derives_example_rules_from_edited_limits(
    tmp_path: Path,
) -> None:
    from metrics_book.perf.format import format_rules

    script = Path(__file__).resolve().parents[2] / "scripts/sync_assets.py"
    sync = runpy.run_path(str(script))
    example = tmp_path / "example"
    testkit.project(example, "ecommerce")
    budget = example / "perf/budgets.yml"
    edited = budget.read_text().replace("maximum: 800", "maximum: 801")
    budget.write_text(edited)
    rules, _ = format_rules(example, write=True)
    expected_example = sync["expected_example"]
    expected_example.__globals__["EXAMPLE"] = example
    expected = expected_example()
    assert expected[rules] == rules.read_text()
    rules.write_text("stale rules\n")
    sync["write"](
        {
            path: text
            for path, text in expected.items()
            if path.is_relative_to(rules.parent)
        },
        [rules.parent],
    )
    assert format_rules(example, write=False) == (rules, False)
    assert budget.read_text() == edited


def acme_without_limits(tmp_path: Path, *, empty_file: bool) -> Path:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    (root / RULES).unlink(missing_ok=True)
    budget = root / "perf/budgets.yml"
    if empty_file:
        budget.write_text("format: 1\nbudgets: []\n")
    else:
        budget.unlink()
    return root


def assert_still_valid_without_rules(root: Path) -> None:
    from metrics_book.perf.format import format_rules, main

    assert format_rules(root, write=True) == (root / RULES, False)
    assert not (root / RULES).exists()
    assert main([str(root / "stack.yml"), "--json"]) == 0


def test_an_empty_budget_file_and_no_rules_keep_existing_projects_valid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.perf.format import format_rules

    root = acme_without_limits(tmp_path, empty_file=True)
    monkeypatch.chdir(root)
    format_rules(root, write=True)
    assert_still_valid_without_rules(root)


def test_no_limits_and_no_rules_keep_existing_projects_valid(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mb_with_containers: Callable[..., Result],
) -> None:
    root = acme_without_limits(tmp_path, empty_file=False)
    monkeypatch.chdir(root)
    # Removing limits changes tracked runtime. Formatting refreshes it without
    # adding a base rule file to an existing project.
    refreshed = mb_with_containers("fmt", "--json")
    assert refreshed.exit_code == 0, refreshed.output
    result = mb_with_containers("fmt", "--check", "--json")
    assert result.exit_code == 0, result.output
    assert "perf_rules" not in {
        entry["name"] for entry in json.loads(result.stdout)["formatters"]
    }
    assert_still_valid_without_rules(root)


def test_init_writes_the_rules_fmt_would_write_and_passes_fmt_check(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mb_with_containers: Callable[..., Result],
) -> None:
    from metrics_book.perf.format import format_rules

    root = tmp_path / "acme"
    init_project(root, "acme")
    assert (root / RULES).is_file()
    assert format_rules(root, write=False) == (root / RULES, False)
    monkeypatch.chdir(root)
    checked = mb_with_containers("fmt", "--check", "--json")
    assert checked.exit_code == 0, checked.output


def test_budgets_require_missing_rules_and_fmt_creates_them(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    (root / RULES).unlink(missing_ok=True)
    monkeypatch.chdir(root)
    arguments = ["fmt", "perf/budgets.yml", "--json"]
    checked = CliRunner().invoke(app, [*arguments, "--check"])
    assert checked.exit_code == 1, checked.output
    assert not (root / RULES).exists()
    written = CliRunner().invoke(app, arguments)
    assert written.exit_code == 0, written.output
    assert json.loads(written.stdout)["changed"] == [RULES]
    [formatter] = json.loads(written.stdout)["formatters"]
    assert formatter["name"] == "perf_rules"
    assert CliRunner().invoke(app, [*arguments, "--check"]).exit_code == 0


def test_non_utf8_budgets_return_a_refusal_without_changing_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    rules = root / RULES
    rules.parent.mkdir(parents=True, exist_ok=True)
    rules.write_text("keep existing rules\n")
    (root / "perf/budgets.yml").write_bytes(b"format: 1\nbudgets: \xff")
    monkeypatch.chdir(root)
    result = CliRunner().invoke(app, ["fmt", "perf/budgets.yml", "--json"])
    assert result.exit_code == 1, result.output
    [formatter] = json.loads(result.stdout)["formatters"]
    assert "Traceback" not in formatter["output_tail"]
    [finding] = formatter["findings"]
    assert finding["code"] == "perf_rules_invalid"
    assert finding["field"] == "perf/budgets.yml"
    assert finding["value"] == len(b"format: 1\nbudgets: ")
    assert "UTF-8" in finding["rule"] and "UTF-8" in finding["suggestion"]
    assert rules.read_text() == "keep existing rules\n"


@pytest.mark.parametrize(
    ("replacement", "field", "value", "suggestion"),
    [
        (
            "maximum: -1",
            "budgets[0].maximum",
            -1,
            "set maximum to an integer such as 0",
        ),
        (
            "maximum: true",
            "budgets[0].maximum",
            True,
            "set maximum to an integer such as 0",
        ),
        (
            "maximum: 1.5",
            "budgets[0].maximum",
            1.5,
            "set maximum to an integer such as 0",
        ),
        ("maximum: 1\n    surprise: 42", "budgets[0].surprise", 42, "write a mapping"),
        (
            "maximum: 1\n    selector: unexpected",
            "budgets[0].selector",
            "unexpected",
            "remove selector",
        ),
        (
            "maximum: 1\n  - name: transform_wall_time\n"
            "    measure: transform_wall_ms\n    maximum: 2",
            "budgets[1].name",
            "transform_wall_time",
            "give each budget a different snake_case name",
        ),
        (
            "maximum: 1"
            + "".join(
                f"\n  - {{name: extra_{index}, measure: transform_wall_ms, maximum: 0}}"
                for index in range(97)
            ),
            "budgets",
            101,
            "write budgets as a list of at most 100 entries",
        ),
    ],
    ids=[
        "negative",
        "boolean",
        "fraction",
        "unknown_key",
        "forbidden_selector",
        "duplicate_name",
        "entry_count",
    ],
)
def test_invalid_budgets_report_the_field_value_rule_and_passing_suggestion(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    replacement: str,
    field: str,
    value: object,
    suggestion: str,
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget = root / "perf/budgets.yml"
    budget.write_text(budget.read_text().replace("maximum: 300000", replacement))
    monkeypatch.chdir(root)
    result = CliRunner().invoke(app, ["fmt", "perf/budgets.yml", "--json"])
    assert result.exit_code == 1, result.output
    [finding] = json.loads(result.stdout)["formatters"][0]["findings"]
    assert finding["field"] == field
    assert finding["value"] == value and type(finding["value"]) is type(value)
    assert finding["rule"] and suggestion in finding["suggestion"]
    budget.write_text(budget.read_text().replace(replacement, "maximum: 0"))
    assert CliRunner().invoke(app, ["fmt", "perf/budgets.yml", "--json"]).exit_code == 0
