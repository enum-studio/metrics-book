"""The Python tools run for real, from a folder with no pyproject.toml, no uv
workspace and no config of its own: the way they run in a project."""

from pathlib import Path

import pytest

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.runner import CheckResult, run_checks, subprocess_runner
from metrics_book.checks.tools import CONFIG
from metrics_book.dbt_profile import PROFILE_NAME

CLEAN_PYTHON = "import json\n\nprint(json.dumps({}))\n"
CLEAN_MODEL = "select 1 as order_id\n"
DBT_MODEL = "transform/models/acme/staging/stg_acme__orders.sql"
# What dbt needs to parse the project: it names the profile the CLI writes.
DBT_PROJECT = f"name: acme\nconfig-version: 2\nprofile: {PROFILE_NAME}\n"


@pytest.fixture(autouse=True)
def bare_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "transform").mkdir()
    (tmp_path / "transform/dbt_project.yml").write_text(DBT_PROJECT)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def write(name: str, text: str) -> Path:
    path = Path(name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def run(*names: str, only: str | None = None) -> dict[str, CheckResult]:
    paths = [Path(name) for name in names]
    planned = [
        invocation
        for check in checks_for(paths, all=False)
        if only is None or check.name == only
        for invocation in invocations(check, paths)
    ]
    return {
        result.name: result
        for result in run_checks(planned, subprocess_runner, Path.cwd())
    }


def test_clean_files_pass_every_python_tool() -> None:
    write("jobs/load.py", CLEAN_PYTHON)
    write(DBT_MODEL, CLEAN_MODEL)
    write("compose.yml", "services:\n  api:\n    image: api\n")
    folder_before = sorted(Path.cwd().rglob("*"))
    configs_before = sorted(CONFIG.rglob("*"))

    results = run("jobs/load.py", DBT_MODEL, "compose.yml")

    # Ruff keeps its cache in the folder it runs in, so mb check tells it not to;
    # sqlfmt, sqlfluff and yamllint write nothing. Neither writes beside the configs.
    assert sorted(Path.cwd().rglob("*")) == folder_before
    assert sorted(CONFIG.rglob("*")) == configs_before
    assert {name: result.passed for name, result in results.items()} == {
        "ruff_check": True,
        "ruff_format": True,
        "sqlfmt": True,
        "sqlfluff_lint": True,
        "dbt_rules": True,
        "staging_contracts": True,
        "dbt_dialect": True,
        "yamllint": True,
        "model_folder_readmes": True,
    }


@pytest.mark.parametrize(
    ("check", "name", "text", "complaint"),
    [
        ("ruff_check", "jobs/load.py", "import os\n", "F401"),
        (
            "ruff_format",
            "jobs/load.py",
            "x = {  'a':1}\n",
            "1 file would be reformatted",
        ),
        (
            "sqlfmt",
            DBT_MODEL,
            "SELECT orders.order_id FROM raw.orders AS orders\n",
            "1 file failed formatting check",
        ),
        (
            "sqlfluff_lint",
            DBT_MODEL,
            "select orders.order_id from raw.orders as orders "
            "where orders.status <> 'open'\n",
            "CV01",
        ),
        ("yamllint", "compose.yml", "services:\n  api:  1\n", "colons"),
    ],
)
def test_a_file_that_breaks_a_standard_fails_its_tool(
    check: str, name: str, text: str, complaint: str
) -> None:
    write(name, text)

    result = run(name, only=check)[check]

    assert not result.passed
    assert complaint in result.output_tail


@pytest.mark.parametrize(
    ("check", "name", "text", "local_config_name", "local_config", "complaint"),
    [
        (
            "ruff_check",
            "jobs/load.py",
            "import os\n",
            "ruff.toml",
            '[lint]\nignore = ["F401"]\n',
            "F401",
        ),
        (
            "sqlfluff_lint",
            DBT_MODEL,
            "select orders.order_id from raw.orders as orders "
            "where orders.status <> 'open'\n",
            ".sqlfluff",
            "[sqlfluff]\nexclude_rules = CV01\n",
            "CV01",
        ),
        (
            "yamllint",
            "compose.yml",
            "services:\n  api:  1\n",
            ".yamllint",
            "rules:\n  colons: disable\n",
            "colons",
        ),
    ],
)
def test_a_config_in_the_repository_does_not_change_the_result(
    check: str,
    name: str,
    text: str,
    local_config_name: str,
    local_config: str,
    complaint: str,
) -> None:
    write(name, text)
    write(local_config_name, local_config)

    result = run(name, only=check)[check]

    assert not result.passed
    assert complaint in result.output_tail
