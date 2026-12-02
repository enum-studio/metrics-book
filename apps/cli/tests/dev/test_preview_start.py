from pathlib import Path

from typer.testing import CliRunner

from metrics_book.cli import app


def test_initialized_template_has_no_git_assignment(tmp_path: Path) -> None:
    root = tmp_path / "project"
    runner = CliRunner()
    initialized = runner.invoke(app, ["init", str(root), "--name", "preview_start"])
    assert initialized.exit_code == 0, initialized.output
    installed = runner.invoke(
        app, ["templates", "install", "ecommerce", "--project", str(root)]
    )
    assert installed.exit_code == 0, installed.output
    assert not (root / "access/assignments.yml").exists()
