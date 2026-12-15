"""The dbt checks as `mb check` plans them."""

import sys
from pathlib import Path

import pytest
import testkit
from dbt_rules_support import write_project

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.runner import run_checks, subprocess_runner

MODEL = Path("transform/models/orders.sql")
MODEL_YML = Path("transform/models/orders.yml")
BUILD_CHECKS = {"dbt_catalog", "dbt_project_evaluator"}
PARSE_CHECKS = {"dbt_rules", "staging_contracts"}


@pytest.fixture(autouse=True)
def in_a_dbt_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write_project(tmp_path / "transform", {"models/orders.sql": "select 1 as a\n"})
    (tmp_path / "other").mkdir()
    (tmp_path / "other/migration.sql").write_text("select 1;\n")
    monkeypatch.chdir(tmp_path)


def names(paths: list[Path], *, all: bool) -> set[str]:
    return {check.name for check in checks_for(paths, all=all)}


def test_the_rules_run_for_a_model_or_yml_and_the_build_checks_only_with_all() -> None:
    assert names([MODEL], all=False) >= PARSE_CHECKS
    assert names([MODEL_YML], all=False) >= PARSE_CHECKS
    assert names([MODEL], all=False).isdisjoint(BUILD_CHECKS)
    assert names([MODEL], all=True) >= BUILD_CHECKS
    for suffix in (".SQL", ".Sql"):
        assert {"sqlfmt", "sqlfluff_lint"} <= names(
            [MODEL.with_suffix(suffix)], all=False
        )


def test_sql_outside_a_dbt_project_is_not_dbt_sql() -> None:
    assert names([Path("other/migration.sql")], all=True).isdisjoint(
        PARSE_CHECKS | BUILD_CHECKS
    )


@pytest.mark.parametrize("name", sorted(PARSE_CHECKS))
def test_one_command_checks_every_changed_file_with_mbs_own_interpreter(
    name: str,
) -> None:
    (check,) = (c for c in checks_for([MODEL], all=False) if c.name == name)

    (invocation,) = invocations(check, [MODEL, MODEL_YML])

    assert invocation.argv == (
        sys.executable,
        "-I",
        "-m",
        "metrics_book.dbt_rules"
        + (".contracts" if name == "staging_contracts" else ""),
        "--",
        MODEL.as_posix(),
        MODEL_YML.as_posix(),
    )


def test_a_project_can_turn_each_check_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = testkit.project(tmp_path / "acme", "acme")
    stack = project / "stack.yml"
    original = stack.read_text()
    write_project(project / "transform", {"models/orders.sql": "select 1\n"})
    monkeypatch.chdir(project)

    for check in sorted(PARSE_CHECKS | BUILD_CHECKS):
        stack.write_text(original.replace("off: []", f"off: [{check}]"))
        selected = names([MODEL], all=True)
        assert check not in selected
        assert (PARSE_CHECKS | BUILD_CHECKS) - {check} <= selected


@pytest.mark.parametrize(
    "folder, code, suggestion",
    [
        *(
            (folder, "project.unusable", "remove")
            for folder in (
                "",
                "other",
                "transform/lib",
                "access/node_modules",
                "access/.venv",
                "access/.metrics_book",
                "access/dbt_packages",
                "macro-paths: [models/nested]",
                "model-paths: [macros/nested]",
            )
        ),
        *(
            (line, "build.dbt_path_outside", suggestion)
            for line, suggestion in (
                ("model-paths: [../outside]", "into transform/"),
                ("seed-paths: [/tmp]", "into transform/"),
                ('macro-paths: ["{# shared #}../jobs"]', "without Jinja"),
                ("packages-install-path: lib", "packages-install-path: dbt_packages"),
            )
        ),
    ],
)
def test_extra_dbt_projects_and_outside_paths_are_refused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    folder: str,
    code: str,
    suggestion: str,
) -> None:
    root = testkit.project(tmp_path / "acme", "acme")
    if ": " in folder:
        with (root / "transform/dbt_project.yml").open("a") as output:
            output.write(folder + "\n")
    else:
        write_project(root / folder, {})
    monkeypatch.chdir(root)
    planned = [
        i
        for c in checks_for([Path("stack.yml")], all=False)
        if c.name == "dbt_project_layout"
        for i in invocations(c, [Path("stack.yml")])
    ]
    (result,) = run_checks(planned, subprocess_runner, root)
    assert not result.passed
    (finding,) = result.findings
    assert finding["code"] == code
    assert suggestion in str(finding["suggestion"])
    if code == "build.dbt_path_outside":
        assert finding["field"] == "transform/dbt_project.yml:" + folder.split(":")[0]
        assert finding["file"] == "transform/dbt_project.yml"


def test_every_harness_check_orders_shared_packages() -> None:
    selected = {check.name: check for check in checks_for([MODEL], all=True)}
    for name in PARSE_CHECKS | BUILD_CHECKS | {"dbt_dialect"}:
        assert "dbt-packages" in selected[name].resources, name
