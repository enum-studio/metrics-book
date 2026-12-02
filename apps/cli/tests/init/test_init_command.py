import json
import subprocess
from pathlib import Path

import pytest
from cli_support import old_shape
from typer.testing import CliRunner

from metrics_book import __version__
from metrics_book.cli import app


def test_json_is_the_only_output_and_names_the_project(tmp_path: Path) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "acme-shop"), "--json"])

    assert result.exit_code == 0, result.stderr
    assert old_shape(json.loads(result.stdout)) == {
        "root": str((tmp_path / "acme-shop").resolve()),
        "name": "acme_shop",
        "core": __version__,
        "format": 1,
        "first_commit": "made",
    }


def test_name_sets_the_project_name_whatever_the_folder(tmp_path: Path) -> None:
    result = CliRunner().invoke(
        app, ["init", str(tmp_path / "2026"), "--name", "acme", "--json"]
    )

    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout)["name"] == "acme"
    assert "name: acme\n" in (tmp_path / "2026" / "stack.yml").read_text()


def test_a_folder_name_that_makes_no_project_name_asks_for_one(
    tmp_path: Path,
) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "2026")])

    assert result.exit_code == 1
    assert result.stdout == ""
    assert "stack.yml: name: a project name is snake_case" in result.stderr
    assert "set --name" in result.stderr


def test_a_name_given_that_does_not_fit_is_refused(tmp_path: Path) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "a"), "--name", "Acme"])

    assert result.exit_code == 1
    assert "stack.yml: name: a project name is snake_case" in result.stderr
    assert "--name" not in result.stderr


def test_a_folder_named_null_is_refused_untouched_and_a_retry_with_a_name_works(
    tmp_path: Path,
) -> None:
    first = CliRunner().invoke(app, ["init", str(tmp_path / "null")])

    assert first.exit_code == 1
    assert 'stack.yml: name is "null"; YAML reads that word as' in first.stderr
    assert "set --name" in first.stderr
    assert not (tmp_path / "null").exists()

    retry = CliRunner().invoke(app, ["init", str(tmp_path / "null"), "--name", "acme"])

    assert retry.exit_code == 0, retry.stderr
    assert (tmp_path / "null" / "stack.yml").is_file()


def test_a_folder_that_is_not_empty_is_refused(tmp_path: Path) -> None:
    (tmp_path / "notes.txt").write_text("mine\n")

    result = CliRunner().invoke(app, ["init", str(tmp_path), "--name", "acme"])

    assert result.exit_code == 1
    assert "is not empty" in result.stderr


def test_without_json_it_says_what_it_made_and_what_comes_next(
    tmp_path: Path,
) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "acme")])

    assert result.exit_code == 0, result.stderr
    assert result.stdout.startswith(f"Made the project acme in {tmp_path.resolve()}")
    assert "Committed it to a new repository on main." in result.stdout
    assert "mb templates install ecommerce" in result.stdout


@pytest.mark.usefixtures("no_git_identity")
def test_without_a_git_identity_it_says_the_files_are_not_committed(
    tmp_path: Path,
) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "acme")])

    assert result.exit_code == 0, result.stderr
    assert "Git has no identity to commit as" in result.stdout
    assert "set user.name and user.email" in result.stdout
    assert "mb templates install ecommerce" in result.stdout


@pytest.mark.usefixtures("no_git_identity")
def test_without_a_git_identity_json_says_there_is_no_commit(tmp_path: Path) -> None:
    result = CliRunner().invoke(app, ["init", str(tmp_path / "acme"), "--json"])

    assert result.exit_code == 0, result.stderr
    assert json.loads(result.stdout)["first_commit"] == "no_git_identity"


def test_inside_a_repository_it_says_nothing_is_committed(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "--quiet", str(tmp_path)], check=True)

    result = CliRunner().invoke(app, ["init", str(tmp_path / "acme")])

    assert result.exit_code == 0, result.stderr
    assert (
        f"It is inside the repository at {tmp_path.resolve()}; "
        "mb init committed nothing." in result.stdout
    )


def test_a_folder_that_cannot_be_made_is_a_refusal_not_a_traceback(
    tmp_path: Path,
) -> None:
    (tmp_path / "afile").write_text("x\n")
    target = tmp_path / "afile" / "x"

    result = CliRunner().invoke(app, ["init", str(target), "--name", "acme", "--json"])

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"], refusal["value"]) == (
        1,
        "init.refused",
        str(target),
    )
    assert "Not a directory" in refusal["rule"]
    assert refusal["suggestion"]
