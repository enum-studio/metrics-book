"""python -m metrics_book.dbt_rules: which project a path names, and what it prints."""

from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.checks.findings import split_findings
from metrics_book.checks.syncs import project_of
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import Conventions
from metrics_book.dbt_rules import __main__ as entry
from metrics_book.dbt_rules.__main__ import main
from metrics_book.dbt_rules.projects import conventions_root, dbt_project_of
from metrics_book.dbt_rules.rules import Failure

UNTESTED = {
    "models/acme/intermediate/int_acme__merge_events.sql": "select 1 as event_id\n",
    "models/acme/intermediate/intermediate.yml": (
        "models:\n  - name: int_acme__merge_events\n"
    ),
}


@pytest.mark.parametrize("name", ["transform", "dbt"])
@pytest.mark.parametrize("managed", [False, True])
def test_conventions_root_uses_stack_owner_then_standalone_layout(
    tmp_path: Path, name: str, managed: bool
) -> None:
    project = write_project(tmp_path / name, {})
    if managed:
        (tmp_path / "stack.yml").touch()
    expected = tmp_path if managed or name == "transform" else project
    assert conventions_root(project) == expected


def test_each_failure_is_one_line_and_a_project_reached_twice_is_checked_once(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(tmp_path / "acme", UNTESTED)

    yml = project / "models/acme/intermediate/intermediate.yml"

    code = main([str(yml), str(project / "models")])

    (line,) = capsys.readouterr().out.splitlines()
    assert code == 1
    assert line.startswith(f"{yml}: int_acme__merge_events: ")


@pytest.mark.parametrize(
    ("flag", "mode"),
    [
        ("--catalog", "catalog_failures_after_build"),
        ("--evaluator", "evaluator_findings"),
    ],
)
def test_each_flag_runs_its_own_mode_and_no_other(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    flag: str,
    mode: str,
) -> None:
    project = write_project(tmp_path / "acme", {})
    ran: list[str] = []

    def stand_in(name: str) -> object:
        def run(
            project: Path,
            *,
            conventions: Conventions,
            default_style: frozenset[str],
            house_style: bool,
            excepted_models: frozenset[str],
            exceptions: Exceptions | None = None,
        ) -> list[Failure]:
            ran.append(name)
            return [Failure(project.as_posix(), name, "ran")]

        return run

    for name in (
        "parse_failures",
        "catalog_failures_after_build",
        "evaluator_findings",
    ):
        monkeypatch.setattr(entry, name, stand_in(name))

    code = main([flag, str(project)])

    assert ran == [mode]
    assert code == 1
    assert capsys.readouterr().out == f"{project}: {mode}: ran\n"


def test_a_project_that_keeps_the_rules_prints_nothing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "acme",
        {"models/acme/staging/stg_acme__events.sql": "select 1 as event_id\n"},
    )

    assert main([str(project)]) == 0
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize("house_style", [False, True])
def test_a_bigquery_mart_of_a_refused_type_is_a_finding_with_its_code(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], house_style: bool
) -> None:
    project = write_project(
        tmp_path / "acme" / "transform",
        {
            "models/marts/fct_events.sql": "select 1 as amount\n",
            "models/marts/fct_events.yml": "models:\n"
            "  - name: fct_events\n"
            "    config: {contract: {enforced: true}}\n"
            "    columns:\n"
            "      - {name: amount, data_type: bignumeric}\n",
        },
    )
    (project.parent / "stack.yml").write_text("warehouse:\n  type: bigquery\n")

    assert main([str(project)], house_style=house_style) == 1

    found, rest = split_findings(capsys.readouterr().out)
    (finding,) = [each for each in found if each["code"] == "copy.type_refused"]
    assert finding["file"] == str(project / "models/marts/fct_events.yml")
    assert finding["field"] == "fct_events.amount"
    assert finding["value"] == "bignumeric"
    assert "NUMERIC" in str(finding["suggestion"])
    assert "copy.type_refused" not in rest and "bignumeric" not in rest


def test_a_project_dbt_cannot_be_set_up_for_is_a_failure_that_says_why(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "acme", {"models/broken.sql": "select * from {{ ref('nothing') }}\n"}
    )

    code = main([str(project)])

    output = capsys.readouterr().out
    assert code == 1
    assert output.startswith(f"{project / 'dbt_project.yml'}: acme: dbt parse failed")
    assert "nothing" in output


def test_a_path_outside_any_dbt_project_is_a_usage_error(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as raised:
        main([str(tmp_path / "models/x.sql")])

    assert raised.value.code == 2


def test_a_project_uses_transform_despite_a_root_decoy(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").touch()
    write_project(tmp_path, {}, name="decoy")
    installed = tmp_path / "transform/packages/shared"
    write_project(installed, {"models/a.sql": "select 1\n"}, name="shared")
    write_project(tmp_path / "transform", {}, name="acme")

    assert dbt_project_of(installed / "models/a.sql") == tmp_path / "transform"
    assert dbt_project_of(tmp_path / "elsewhere/b.sql") is None


@pytest.mark.parametrize("managed", [False, True])
def test_a_worktree_inside_another_checkout_is_its_own_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, managed: bool
) -> None:
    worktree = tmp_path / ".claude/worktrees/inner"
    for checkout in (tmp_path, worktree):
        write_project(checkout / "transform" if managed else checkout, {})
        if managed:
            (checkout / "stack.yml").touch()
    (tmp_path / ".git").mkdir()
    (worktree / ".git").write_text("gitdir: elsewhere\n")
    project = worktree / "transform" if managed else worktree
    monkeypatch.chdir(worktree)

    assert dbt_project_of(project / "models/a.sql") == project
    assert conventions_root(project) == worktree
    assert project_of(worktree / "syncs.yml") == (worktree if managed else None)


@pytest.mark.parametrize("folder", ["dbt_packages/hub", "packages/shared"])
def test_a_package_with_a_git_folder_still_belongs_to_the_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, folder: str
) -> None:
    (tmp_path / "stack.yml").touch()
    transform = write_project(tmp_path / "transform", {})
    package = write_project(transform / folder, {}, name="shared")
    (package / ".git").mkdir()
    (package / "stack.yml").touch()
    monkeypatch.chdir(package)

    assert dbt_project_of(package / "models/a.sql") == transform
    assert conventions_root(package) == tmp_path


def test_a_git_package_belongs_to_its_standalone_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = write_project(tmp_path / "acme", {})
    package = write_project(project / "dbt_packages/hub", {}, name="hub")
    (package / ".git").mkdir()
    monkeypatch.chdir(package)

    assert dbt_project_of(package / "models/a.sql") == project


def test_a_checkout_without_a_project_belongs_to_the_one_around_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "stack.yml").touch()
    transform = write_project(tmp_path / "transform", {})
    (tmp_path / "pipelines/.git").mkdir(parents=True)
    monkeypatch.chdir(tmp_path / "pipelines")

    assert project_of(tmp_path / "pipelines/acme.py") == tmp_path
    assert dbt_project_of(transform / "models/a.sql") == transform
