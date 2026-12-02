import json
import sys
from collections.abc import Sequence
from pathlib import Path

import pytest
from cli_support import FakeRunner, Repository, argv, old_shape
from typer.testing import CliRunner

from metrics_book.checks.runner import Outcome
from metrics_book.checks.tools import CONFIG
from metrics_book.cli import app
from metrics_book.commands import fmt as fmt_command

PY = "apps/cli/src/metrics_book/a.py"
# The tools run from mb's own environment with the configs mb ships, as mb check
# runs them, so mb fmt works in a project with no uv workspace. Isolated mode
# prevents project files from shadowing host tools or standard library modules.
RUFF_FORMAT = (
    f"{sys.executable} -I -m ruff format --no-cache --config {CONFIG}/ruff_config.toml"
)
SQLFMT = f"{sys.executable} -I -m sqlfmt --reset-cache --config {CONFIG}/sqlfmt.toml"


@pytest.fixture(autouse=True)
def fake_in_place(fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fmt_command, "runner", fake_runner)


@pytest.fixture
def project(repository: Repository) -> Repository:
    for name in (PY, "apps/api/src/server.ts", "apps/api/drizzle/0001_start.sql"):
        repository.write(name)
    for name in (
        "transform/dbt_project.yml",
        "transform/models/orders.sql",
        "pnpm-lock.yaml",
        "package.json",
    ):
        repository.write(name)
    repository.git("config", "gc.auto", "0")
    repository.git("config", "maintenance.auto", "false")
    repository.commit("a project")
    return repository


def test_check_mode_runs_each_formatter_in_check_mode_on_the_files_it_owns(
    project: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["fmt", "--check"])

    assert result.exit_code == 0
    assert fake_runner.calls == [
        argv(f"{RUFF_FORMAT} --check -- {PY}"),
        argv(f"{SQLFMT} --check -- transform/models/orders.sql"),
        argv(
            "pnpm exec prettier --check -- "
            "apps/api/src/server.ts package.json transform/dbt_project.yml"
        ),
    ]


def test_write_mode_formats_in_place(
    project: Repository, fake_runner: FakeRunner
) -> None:
    CliRunner().invoke(app, ["fmt"])

    assert fake_runner.calls[0] == argv(f"{RUFF_FORMAT} -- {PY}")
    assert fake_runner.calls[2][:4] == argv("pnpm exec prettier --write")


def test_paths_narrow_what_is_formatted_and_are_read_from_where_the_command_ran(
    project: Repository, fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(project.root / "apps" / "cli")

    CliRunner().invoke(app, ["fmt", "--check", "src"])

    assert fake_runner.calls == [argv(f"{RUFF_FORMAT} --check -- {PY}")]


def test_a_path_outside_the_repository_is_refused(
    project: Repository,
    fake_runner: FakeRunner,
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    result = CliRunner().invoke(app, ["fmt", str(tmp_path_factory.mktemp("elsewhere"))])

    assert result.exit_code == 1
    assert "outside the repository" in result.stderr
    assert fake_runner.calls == []


def test_a_formatter_that_would_change_something_fails_check_mode(
    project: Repository, fake_runner: FakeRunner
) -> None:
    fake_runner.failing.add("ruff")

    result = CliRunner().invoke(app, ["fmt", "--check"])

    assert result.exit_code == 1
    assert "FAIL  ruff" in result.stdout


def test_json_lists_each_formatter_that_ran(
    project: Repository, fake_runner: FakeRunner
) -> None:
    fake_runner.failing.add("sqlfmt")

    result = CliRunner().invoke(app, ["fmt", "--check", "--json"])

    document = json.loads(result.stdout)
    assert result.exit_code == 1
    assert document["passed"] is False
    assert [(entry["name"], entry["passed"]) for entry in document["formatters"]] == [
        ("ruff", True),
        ("sqlfmt", False),
        ("prettier", True),
    ]


def test_prettier_formats_only_where_a_package_json_is_at_the_root(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    repository.write("compose.yml", "services: {}\n")
    repository.commit("a yaml file")

    CliRunner().invoke(app, ["fmt", "--check"])
    assert fake_runner.calls == []

    repository.write("package.json", "{}\n")
    repository.commit("a node repository")
    CliRunner().invoke(app, ["fmt", "--check"])
    assert fake_runner.calls == [
        argv("pnpm exec prettier --check -- compose.yml package.json")
    ]


def test_nothing_to_format_passes(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["fmt", "--check", "--json"])

    assert result.exit_code == 0
    assert old_shape(json.loads(result.stdout)) == {"passed": True, "formatters": []}
    assert fake_runner.calls == []


def rewrites_python(command: Sequence[str], cwd: Path) -> Outcome:
    """A formatter that changes the one Python file it is given, where it runs."""
    if PY in command:
        (cwd / PY).write_text("formatted\n")
    return Outcome(0, "")


def test_dry_run_shows_the_diff_and_leaves_every_file_as_it_was(
    project: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(fmt_command, "runner", rewrites_python)
    before = {
        p: p.read_bytes()
        for p in project.root.rglob("*")
        if p.is_file()
        and (
            ".git" not in p.relative_to(project.root).parts
            or p.relative_to(project.root).as_posix() in (".git/index", ".git/HEAD")
            or p.relative_to(project.root).as_posix().startswith(".git/refs/")
        )
    }

    dry = CliRunner().invoke(app, ["fmt", "--dry-run", "--json"])

    document = json.loads(dry.stdout)
    assert (dry.exit_code, document["dry_run"], document["changed"]) == (0, True, [PY])
    assert "+formatted" in document["diff"]
    assert before == {
        p: p.read_bytes()
        for p in project.root.rglob("*")
        if p.is_file()
        and (
            ".git" not in p.relative_to(project.root).parts
            or p.relative_to(project.root).as_posix() in (".git/index", ".git/HEAD")
            or p.relative_to(project.root).as_posix().startswith(".git/refs/")
        )
    }
    real = CliRunner().invoke(app, ["fmt", "--json"])
    assert json.loads(real.stdout)["changed"] == [PY]


def test_check_and_dry_run_together_are_used_wrongly(project: Repository) -> None:
    result = CliRunner().invoke(app, ["fmt", "--check", "--dry-run", "--json"])

    assert (result.exit_code, json.loads(result.stdout)["refusals"][0]["code"]) == (
        2,
        "usage.conflict",
    )


def test_dry_run_runs_prettier_in_listing_mode_on_the_real_tree(
    project: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[list[str], Path]] = []

    def prettier(command: Sequence[str], cwd: Path) -> Outcome:
        calls.append((list(command), cwd))
        if "prettier" in command:
            return Outcome(1, "Scope: 2 projects\nfoo.yml\n" + "package.json\n")
        return Outcome(0, "")

    project.write("package.json", "{}\n")
    project.write("foo.yml", "a:   1\n")
    project.commit("a node repository")
    monkeypatch.setattr(fmt_command, "runner", prettier)

    result = CliRunner().invoke(app, ["fmt", "--dry-run", "--json"])

    document = json.loads(result.stdout)
    [(argv_, where)] = [call for call in calls if "prettier" in call[0]]
    assert (result.exit_code, where) == (0, project.root.resolve())
    assert "--list-different" in argv_ and "--write" not in argv_
    assert set(document["changed"]) == {"foo.yml", "package.json"}
    assert document["listed_without_diff"] == ["prettier"]
    assert all(
        cwd != project.root.resolve() for argv, cwd in calls if "prettier" not in argv
    )


@pytest.mark.parametrize("broken", [False, True])
def test_sqlfmt_loads_each_root_once_and_preserves_usage_exit(
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    broken: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.conventions.load import Loaded, load_conventions
    from metrics_book.dbt_rules import format

    paths = []
    for name in ("first", "second"):
        root = tmp_path / name
        root.mkdir()
        (root / "dbt_project.yml").write_text("name: sample\n")
        (root / "conventions.yml").write_text("format: 1\n")
        path = root / "model.sql"
        if not broken or name != "first":
            path.write_text("select 1\n")
        paths.append(str(path))
    loaded = []

    def counted(root: Path) -> Loaded | None:
        loaded.append(root)
        return load_conventions(root)

    monkeypatch.setattr(format, "load_conventions", counted)
    status = format.main(["--check", *paths])
    assert status == (2 if broken else 0), capfd.readouterr()
    assert loaded == [tmp_path / "first", tmp_path / "second"]
