"""mb apps new: the app's file, and the starter with the app's own name."""

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book import __version__
from metrics_book.app_backends.starter import COPY_ME, WORKSPACE_PACKAGE
from metrics_book.assets.public_documents import APP_STARTER_FILES
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project import FORMAT
from metrics_book.project.app_files import app_file_problems, load_app_files

REPOSITORY = Path(__file__).resolve().parents[4]
EXAMPLE = REPOSITORY / "examples/app-starter"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(project)
    return project


def new(*arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(app, ["apps", "new", *arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def files(folder: Path) -> list[str]:
    return sorted(
        path.relative_to(folder).as_posix()
        for path in folder.rglob("*")
        if path.is_file()
    )


def test_the_file_it_writes_passes_the_rules_of_the_check(root: Path) -> None:
    done = new("stock_orders", "--origin", "https://stock.example.com")

    assert done["changed"] == ["apps/stock_orders.yml"]
    [made] = load_app_files(root)
    assert made.document["label"] == "Stock orders"
    assert made.document["origin"] == "https://stock.example.com"
    assert app_file_problems(root, [made], ()) == []
    assert any("CODEOWNERS" in step for step in done["next"])


def test_the_starter_holds_the_apps_own_name_and_a_released_package(
    root: Path, tmp_path: Path
) -> None:
    new("stock_orders", "--starter", "../stock")

    folder = tmp_path / "stock"
    assert files(folder) == sorted(
        name for name in APP_STARTER_FILES if not name.startswith("project/")
    )
    text = "".join((folder / name).read_text() for name in files(folder))
    for left in ("app_starter", "app-starter", "App starter", "workspace:"):
        assert left not in text
    assert "mb apps new" not in (folder / "README.md").read_text().split("##")[0]
    package = json.loads((folder / "package.json").read_text())
    assert package["name"] == "stock-orders"
    assert package["dependencies"] == {"@metrics-book/app": __version__}
    assert [path.name for path in tmp_path.iterdir()] == ["project", "stock"]


def test_a_dry_run_shows_every_file_and_writes_none(root: Path, tmp_path: Path) -> None:
    done = new("purchasing", "--starter", "../purchasing", "--dry-run")

    assert done["changed"] == []
    assert "+++ b/apps/purchasing.yml" in done["diff"]
    assert "purchasing/src/app.ts" in done["diff"]
    assert files(tmp_path) == ["project/stack.yml"]


def test_a_declared_app_is_left_as_it_is(root: Path) -> None:
    new("purchasing")
    before = (root / "apps/purchasing.yml").read_bytes()

    refused = new("purchasing", "--starter", "../purchasing", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_EXISTS
    assert (root / "apps/purchasing.yml").read_bytes() == before
    assert not (root.parent / "purchasing").exists()


def test_a_folder_with_files_is_refused_and_nothing_is_declared(
    root: Path, tmp_path: Path
) -> None:
    (tmp_path / "mine").mkdir()
    (tmp_path / "mine/notes.txt").write_text("keep")

    refused = new("purchasing", "--starter", "../mine", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_STARTER_FOLDER
    assert files(tmp_path) == ["mine/notes.txt", "project/stack.yml"]


@pytest.mark.parametrize(
    ("arguments", "code", "exit_code"),
    [
        (["goals"], codes.APPS_NAME_TAKEN, 1),
        (["Purchasing"], codes.APPS_INVALID, 2),
        (["../out"], codes.APPS_INVALID, 2),
        (
            ["one", "--origin", "http://one.example.com"],
            codes.APPS_ORIGIN_NOT_HTTPS,
            1,
        ),
        (
            ["one", "--origin", "https://one.example.com/app"],
            codes.APPS_ORIGIN_NOT_BARE,
            1,
        ),
        (["one", "--owner", "nobody"], codes.APPS_INVALID, 1),
    ],
)
def test_what_the_check_refuses_is_not_written(
    root: Path, arguments: list[str], code: str, exit_code: int
) -> None:
    refused = new(*arguments, exit_code=exit_code)

    assert refused["refusals"][0]["code"] == code
    assert files(root) == ["stack.yml"]


def test_the_wheel_carries_every_file_of_the_example_and_no_other() -> None:
    listed = subprocess.run(
        ["git", "ls-files", "."],
        cwd=EXAMPLE,
        capture_output=True,
        text=True,
        check=True,
    )

    assert sorted(listed.stdout.split()) == sorted(APP_STARTER_FILES)


def test_the_example_still_holds_the_words_a_copy_replaces() -> None:
    assert COPY_ME in (EXAMPLE / "README.md").read_text()
    assert WORKSPACE_PACKAGE in (EXAMPLE / "package.json").read_text()
