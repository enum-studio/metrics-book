"""`checks: { off: [...] }` in a project's stack.yml turns off the checks it names."""

import json
from pathlib import Path

import pytest
import testkit
from cli_support import FakeRunner
from project_check_support import check_all, choose_review_owner, turn_off
from typer.testing import CliRunner

from metrics_book.checks.builtin import every_file
from metrics_book.checks.registry import Check, checks_for, register
from metrics_book.cli import app
from metrics_book.commands import check as check_command
from metrics_book.project import FORMAT, ProjectError, load_project


@pytest.fixture
def project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_runner: FakeRunner
) -> Path:
    testkit.project(tmp_path / "acme", "acme")
    choose_review_owner(tmp_path / "acme")
    monkeypatch.chdir(tmp_path / "acme")
    monkeypatch.setattr(check_command, "runner", fake_runner)
    return tmp_path / "acme"


def add_own_semgrep_rules(project: Path) -> None:
    (project / ".semgrep").mkdir()
    (project / ".semgrep" / "rules.yml").write_text("rules: []\n")


@pytest.mark.usefixtures("project")
def test_a_project_runs_every_check_that_applies_until_it_turns_one_off() -> None:
    _, checks = check_all()

    assert checks.keys() >= {"yamllint", "gitleaks_tree", "semgrep_core_rules"}


def test_a_check_turned_off_does_not_run_and_the_others_do(project: Path) -> None:
    turn_off(project, "yamllint")

    _, checks = check_all()

    assert "yamllint" not in checks
    assert checks.keys() >= {"gitleaks_tree", "semgrep_core_rules"}


def test_turning_semgrep_off_is_refused_with_the_core_rules(
    project: Path,
) -> None:
    turn_off(project, "semgrep")

    assert_semgrep_required()


def test_turning_semgrep_off_is_refused_with_a_projects_own_rules(
    project: Path,
) -> None:
    add_own_semgrep_rules(project)
    turn_off(project, "semgrep")

    assert_semgrep_required()


def test_turning_the_core_rules_off_is_refused_with_a_projects_own_rules(
    project: Path,
) -> None:
    add_own_semgrep_rules(project)
    turn_off(project, "semgrep_core_rules")

    assert_semgrep_required()


def assert_semgrep_required() -> None:
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "check_required"


def test_a_stack_yml_changed_between_two_runs_is_read_again(project: Path) -> None:
    turn_off(project, "yamllint")
    assert "yamllint" not in check_all()[1]

    stack = project / "stack.yml"
    stack.write_text(stack.read_text().replace("off: [yamllint]", "off: []"))

    assert "yamllint" in check_all()[1]


@pytest.mark.usefixtures("isolated_registry")
def test_a_check_another_module_registers_honours_off_too(project: Path) -> None:
    register(Check("metric_names", "semantic", ("true",), every_file))
    register(Check("term_owners", "semantic", ("true",), every_file))
    turn_off(project, "metric_names")

    selected = {check.name for check in checks_for([Path("README.md")], all=False)}

    assert selected == {"term_owners"}


@pytest.mark.usefixtures("isolated_registry")
def test_a_name_turns_off_the_check_and_the_variants_that_say_they_belong_to_it(
    project: Path,
) -> None:
    register(Check("dbt_rules", "sql", ("true",), every_file))
    register(
        Check("dbt_rules_core", "sql", ("true",), every_file, group="dbt_rules"),
    )
    turn_off(project, "dbt_rules")

    assert checks_for([Path("README.md")], all=False) == []


@pytest.mark.usefixtures("isolated_registry")
def test_a_variants_own_name_turns_off_only_the_variant(project: Path) -> None:
    register(Check("dbt_rules", "sql", ("true",), every_file))
    register(
        Check("dbt_rules_core", "sql", ("true",), every_file, group="dbt_rules"),
    )
    turn_off(project, "dbt_rules_core")

    selected = {check.name for check in checks_for([Path("README.md")], all=False)}

    assert selected == {"dbt_rules"}


def test_a_name_that_is_no_check_is_refused_with_the_names_a_project_can_turn_off(
    project: Path,
) -> None:
    turn_off(project, "semgrp")

    with pytest.raises(ProjectError) as refused:
        checks_for([Path("README.md")], all=False)

    sentence = str(refused.value)
    assert sentence.startswith("stack.yml: checks.off names semgrp, which is no check")
    assert "yamllint" in sentence
    assert "semgrep" not in sentence


def test_mb_check_prints_the_refusal_and_exits_2(project: Path) -> None:
    turn_off(project, "semgrp")

    result = CliRunner().invoke(app, ["check", "--all", "--json"])

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"]) == (2, "project.unusable")
    assert "semgrp, which is no check" in refusal["rule"]


@pytest.mark.parametrize(
    ("stack_text", "named"),
    [
        (f"format: {FORMAT}\nname: [\n", "stack.yml: line"),
        (f"format: {FORMAT + 1}\n", f"format is {FORMAT + 1}"),
        (f"format: {FORMAT}\nname: acme\n", "'core' is a required property"),
    ],
)
def test_a_stack_yml_that_does_not_read_is_reported_as_mb_secrets_does(
    project: Path, stack_text: str, named: str
) -> None:
    (project / "stack.yml").write_text(stack_text)
    with pytest.raises(ProjectError) as sentence:
        load_project(project)

    result = CliRunner().invoke(app, ["check", "--all"])

    assert result.exit_code == 2
    assert result.stderr.strip() == (
        f"{sentence.value}; fix the named project file, "
        "or run mb init in a new directory"
    )
    assert named in result.stderr
    assert "Traceback" not in result.output
