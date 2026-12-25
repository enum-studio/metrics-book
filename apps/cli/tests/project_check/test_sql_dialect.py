"""sqlfluff lints in the SQL dialect of the project's warehouse, and in duckdb
where there is no project: the core's templates lint as duckdb."""

from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.registry import Invocation, checks_for, invocations
from metrics_book.checks.runner import run_checks, subprocess_runner
from metrics_book.dbt_profile import PROFILE_NAME
from metrics_book.project import parse_yaml

# What dbt needs to parse the project: it names the profile the CLI writes.
DBT_PROJECT = f"name: acme\nconfig-version: 2\nprofile: {PROFILE_NAME}\n"
MODEL = Path("transform/models/orders.sql")
SETTINGS = {
    "duckdb": {},
    "bigquery": {
        "project": "sample",
        "location": "EU",
        "max_bytes_billed_per_query": 1,
        "max_chain_runs_per_day": 1440,
    },
}
# `exclude` is DuckDB's; BigQuery says `except`.
DUCKDB_ONLY_MODEL = "select orders.* exclude (status) from raw.orders as orders\n"


def make_project(path: Path, warehouse: str) -> Path:
    testkit.project(path, "acme")
    stack = path / "stack.yml"
    document = parse_yaml(stack.name, stack.read_text())
    document["warehouse"] = {"type": warehouse, "settings": SETTINGS[warehouse]}
    stack.write_text(yaml.safe_dump(document))
    config = path / "transform/dbt_project.yml"
    # Keep mb init's seed settings: they disable the evaluator package's copy of
    # the project's dbt_project_evaluator_exceptions seed.
    seeds = yaml.safe_load(config.read_text())["seeds"]
    config.write_text(DBT_PROJECT + yaml.safe_dump({"seeds": seeds}))
    (path / MODEL).parent.mkdir(parents=True, exist_ok=True)
    (path / MODEL).write_text(DUCKDB_ONLY_MODEL)
    return path


def sqlfluff_lint() -> Invocation:
    """The one sqlfluff command `mb check` plans here for the model."""
    (planned,) = (
        invocation
        for check in checks_for([MODEL], all=False)
        for invocation in invocations(check, [MODEL])
        if invocation.name == "sqlfluff_lint"
    )
    return planned


@pytest.mark.parametrize("warehouse", ["duckdb", "bigquery"])
def test_the_warehouse_type_is_the_dialect_on_the_command_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, warehouse: str
) -> None:
    monkeypatch.chdir(make_project(tmp_path / "acme", warehouse))

    assert sqlfluff_lint().argv[-4:] == ("--dialect", warehouse, "--", MODEL.as_posix())


def test_a_repository_with_no_stack_yml_lints_in_duckdb(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "transform").mkdir()
    (tmp_path / "transform/dbt_project.yml").write_text("name: core\n")
    # File-only linters receive existing models, including in a core fixture.
    (tmp_path / MODEL).parent.mkdir(parents=True)
    (tmp_path / MODEL).write_text(DUCKDB_ONLY_MODEL)
    monkeypatch.chdir(tmp_path)

    assert sqlfluff_lint().argv[-4:] == ("--dialect", "duckdb", "--", MODEL.as_posix())


def test_a_model_is_read_in_the_dialect_of_the_projects_warehouse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The same model passes in a duckdb project in
    # test_dbt_decides_which_sql_files_are_macros[False].
    monkeypatch.chdir(make_project(tmp_path / "bigquery", "bigquery"))

    (result,) = run_checks([sqlfluff_lint()], subprocess_runner, Path.cwd())

    assert not result.passed, result


@pytest.mark.parametrize("broken", [False, True])
def test_dbt_decides_which_sql_files_are_macros(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, broken: bool
) -> None:
    monkeypatch.chdir(make_project(tmp_path / "acme", "duckdb"))
    if broken:
        MODEL.write_text(
            "{% if execute %}{{ exceptions.raise_compiler_error('probe') }}"
            "{% endif %}\nselect 1 as value\n"
        )
    macros = list(Path("transform/macros").rglob("*.sql"))
    assert macros
    paths = [MODEL, *macros]
    planned = {
        check.name: invocations(check, paths)[0]
        for check in checks_for(paths, all=False)
        if check.name in {"sqlfluff_lint", "sqlfmt"}
    }
    assert all(str(path) in planned["sqlfmt"].argv for path in macros)
    assert all(str(path) in planned["sqlfluff_lint"].argv for path in macros)
    (result,) = run_checks([planned["sqlfluff_lint"]], subprocess_runner, Path.cwd())
    assert result.passed is not broken, result
