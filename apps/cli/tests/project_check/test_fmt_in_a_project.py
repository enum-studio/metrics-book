"""mb fmt in a project fresh from mb init, which has no uv workspace and no Node:
it formats with the tools of mb's own environment and the configs mb ships."""

import json
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.cli import app

UNFORMATTED_PYTHON = "x = {  'a':1}\n"
FORMATTED_PYTHON = 'x = {"a": 1}\n'
UNFORMATTED_MODEL = "SELECT orders.order_id FROM raw.orders AS orders\n"
FORMATTED_MODEL = "select orders.order_id from raw.orders as orders\n"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    testkit.project(tmp_path / "acme", "acme")
    (tmp_path / "acme/jobs/load.py").write_text(UNFORMATTED_PYTHON)
    (tmp_path / "acme/transform/models/orders.sql").write_text(UNFORMATTED_MODEL)
    monkeypatch.chdir(tmp_path / "acme")
    return tmp_path / "acme"


def test_check_mode_fails_on_unformatted_files_and_writes_nothing(
    project: Path,
) -> None:
    result = CliRunner().invoke(app, ["fmt", "--check", "--json", "jobs", "transform"])

    document = json.loads(result.stdout)
    formatters = {entry["name"]: entry["passed"] for entry in document["formatters"]}
    assert result.exit_code == 1
    assert formatters == {"ruff": False, "sqlfmt": False}
    assert (project / "jobs/load.py").read_text() == UNFORMATTED_PYTHON
    assert (project / "transform/models/orders.sql").read_text() == UNFORMATTED_MODEL


def test_write_mode_formats_the_python_and_the_models_and_leaves_prettier_out(
    project: Path,
) -> None:
    result = CliRunner().invoke(app, ["fmt", "--json", "jobs", "transform"])

    ran = [entry["name"] for entry in json.loads(result.stdout)["formatters"]]
    assert result.exit_code == 0, result.output
    assert ran == ["ruff", "sqlfmt"]
    assert (project / "jobs/load.py").read_text() == FORMATTED_PYTHON
    assert (project / "transform/models/orders.sql").read_text() == FORMATTED_MODEL
    assert (
        CliRunner().invoke(app, ["fmt", "--check", "jobs", "transform"]).exit_code == 0
    )


@pytest.mark.parametrize("mode", [[], ["--check"], ["--dry-run"]])
def test_sql_formatting_uses_house_length_and_keeps_managed_macros(
    project: Path, mode: list[str]
) -> None:
    from metrics_book.conventions.load import load_conventions
    from metrics_book.dbt_rules.format import format_invocations

    body = "select " + ", ".join(f"{i} as column_{i}" for i in range(5)) + "\n"
    own = project / "transform/models/orders.sql"
    managed = project / "transform/macros/profiling.sql"
    own.write_text(body)
    managed.write_text(body)
    (project / "conventions.yml").write_text("format: 1\nsql: {line_length: 60}\n")
    paths = [own.relative_to(project), managed.relative_to(project)]
    groups = format_invocations(
        project, paths, ("--check",), loaded=load_conventions(project)
    )
    assert [g.name for g in groups] == ["sqlfmt", "sqlfmt templates"]
    assert [g.argv[g.argv.index("--line-length") + 1] for g in groups] == ["60", "88"]
    result = CliRunner().invoke(app, ["fmt", *mode, "--json", "transform"])
    document = json.loads(result.stdout)
    assert [g["name"] for g in document["formatters"]] == ["sqlfmt", "sqlfmt templates"]
    assert managed.read_text() == body
    if not mode:
        assert result.exit_code == 0, result.output
        assert own.read_text() != body
    else:
        assert own.read_text() == body
        assert result.exit_code == (1 if mode == ["--check"] else 0), result.output
