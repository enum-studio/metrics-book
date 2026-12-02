import json
import subprocess
from pathlib import Path

from typer.testing import CliRunner

from metrics_book.cli import app


def test_init_keeps_bootstrap_metadata_out_of_git(tmp_path: Path) -> None:
    root = tmp_path / "access_project"
    result = CliRunner().invoke(
        app,
        [
            "init",
            str(root),
            "--name",
            "access_project",
            "--admin-email",
            "first@example.com",
            "--admin-provider",
            "oidc",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    metadata = root / ".metrics_book/state/bootstrap.json"
    assert json.loads(metadata.read_text()) == {
        "email": "first@example.com",
        "provider": "oidc",
    }
    tracked = subprocess.run(
        ["git", "-C", str(root), "ls-files"],
        capture_output=True,
        text=True,
        check=True,
        stdin=subprocess.DEVNULL,
    ).stdout.splitlines()
    assert ".metrics_book/state/bootstrap.json" not in tracked
    assert all(
        b"first@example.com" not in (root / name).read_bytes() for name in tracked
    )
    assert "mb access bootstrap" in json.loads(result.stdout)["next"]


def test_init_requires_both_bootstrap_flags_before_writing(tmp_path: Path) -> None:
    root = tmp_path / "access_project"
    result = CliRunner().invoke(
        app,
        [
            "init",
            str(root),
            "--admin-email",
            "first@example.com",
            "--json",
        ],
    )
    assert result.exit_code == 2, result.stdout
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage.conflict"
    assert not root.exists()


def test_init_bootstrap_dry_run_does_not_write_metadata(tmp_path: Path) -> None:
    root = tmp_path / "access_project"
    result = CliRunner().invoke(
        app,
        [
            "init",
            str(root),
            "--admin-email",
            "first@example.com",
            "--admin-provider",
            "oidc",
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    assert "mb access bootstrap" in json.loads(result.stdout)["next"]
    assert not root.exists()
