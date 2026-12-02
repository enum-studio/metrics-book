import fcntl
import os
import signal
import subprocess
import sys
from pathlib import Path

import pytest
import typer
from atomic_support import DRIVER
from typer.testing import CliRunner

from metrics_book.output.dry_run import atomic_applied
from metrics_book.output.result import Result, emit, refusing

FILES = (
    "sample.sql",
    "transform/macros/staging_adapters.sql",
    "warehouse_drops.yml",
    "templates.lock.yml",
)


def project(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    for name, text in zip(
        FILES,
        ("sample\n", "sample filler\n", "existing entry\n", "installed\n"),
        strict=True,
    ):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return root


def contents(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file() and not path.is_relative_to(root / ".metrics_book/state")
    }


def run(
    root: Path, kind: str, name: str, when: str
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", DRIVER, str(root), kind, name, when],
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.parametrize("name", FILES)
@pytest.mark.parametrize("when", ["before", "after"])
def test_sigkill_at_every_landing_can_retry(
    tmp_path: Path, name: str, when: str
) -> None:
    root = project(tmp_path)
    killed = run(root, "kill", name, when)
    assert killed.returncode == -signal.SIGKILL, killed.stderr
    lock = root / "templates.lock.yml"
    if lock.is_file() and lock.read_text() == "removed\n":
        assert (root / FILES[1]).read_text() == "{}\n"
        assert (
            root / FILES[2]
        ).read_text() == "existing entry\nreviewed sample entry\n"
    abandoned = set((root / ".metrics_book/state").glob("atomic-*"))
    retried = run(root, "none", "unused", "before")
    assert retried.returncode == 0, retried.stderr
    assert contents(root) == {
        FILES[1]: b"{}\n",
        FILES[2]: b"existing entry\nreviewed sample entry\n",
        FILES[3]: b"removed\n",
    }
    assert sorted(tmp_path.iterdir()) == [root]
    assert set((root / ".metrics_book/state").glob("atomic-*")) == abandoned


@pytest.mark.parametrize("kind", ["error", "int", "term", "sigint", "hup"])
@pytest.mark.parametrize("when", ["before", "after"])
def test_interruption_rolls_back_landed_files(
    tmp_path: Path, kind: str, when: str
) -> None:
    root = project(tmp_path)
    before = contents(root)
    failed = run(root, kind, "warehouse_drops.yml", when)
    assert failed.returncode != 0
    assert contents(root) == before
    assert sorted(tmp_path.iterdir()) == [root]
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


def test_prepare_error_names_the_project_file(tmp_path: Path) -> None:
    root = project(tmp_path)
    path = root / "warehouse_drops.yml"
    path.chmod(0o444)
    with pytest.raises(PermissionError) as failure:
        atomic_applied(root, lambda pending: (pending / path.name).write_text("new"))
    assert failure.value.filename == str(path)


def test_staging_is_private_inside_the_project_with_a_read_only_parent(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    tmp_path.chmod(0o555)
    observed = []

    def apply(pending: Path) -> None:
        stage = pending.parent
        assert stage.parent == root / ".metrics_book/state"
        assert stage.name.startswith("atomic-")
        assert stage.stat().st_mode & 0o777 == 0o700
        observed.append(stage)
        (pending / "new").write_text("new")

    try:
        atomic_applied(root, apply)
    finally:
        tmp_path.chmod(0o755)
    assert observed and not observed[0].exists()
    assert (root / "new").read_text() == "new"


def test_concurrent_atomic_write_refuses_then_passes_after_unlock(
    tmp_path: Path,
) -> None:
    import json

    root = project(tmp_path)
    app = typer.Typer()

    @app.command()
    @refusing("atomic test")
    def command(json_output: bool = True) -> None:
        atomic_applied(root, lambda pending: None)
        emit("atomic test", Result(), json_output=json_output)

    descriptor = os.open(root, os.O_RDONLY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        result = CliRunner().invoke(app, [])
        refusal = json.loads(result.stdout)["refusals"][0]
        assert result.exit_code == 1
        assert refusal["code"] == "transaction.busy"
        assert refusal["field"] == str(root)
        assert refusal["value"] and refusal["rule"] and refusal["suggestion"]
    finally:
        os.close(descriptor)
    assert CliRunner().invoke(app, []).exit_code == 0


def test_first_and_last_land_in_the_requested_order(tmp_path: Path) -> None:
    root = project(tmp_path)
    # SIGKILL leaves earlier landings visible instead of restoring another run.
    killed = run(root, "kill", "sample.sql", "before")
    assert killed.returncode == -signal.SIGKILL
    assert (
        (root / "warehouse_drops.yml").read_text().endswith("reviewed sample entry\n")
    )
    assert (root / "templates.lock.yml").read_text() == "installed\n"
    assert (root / "sample.sql").exists()


def test_later_atomic_write_keeps_deliberate_changes_after_a_kill(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    assert (
        run(root, "kill", "templates.lock.yml", "after").returncode == -signal.SIGKILL
    )
    (root / "warehouse_drops.yml").write_text("deliberate work\n")
    before = contents(root)
    abandoned = set((root / ".metrics_book/state").glob("atomic-*"))
    atomic_applied(root, lambda pending: None)
    assert contents(root) == before
    assert set((root / ".metrics_book/state").glob("atomic-*")) == abandoned


@pytest.mark.parametrize("number", [signal.SIGINT, signal.SIGTERM, signal.SIGHUP])
def test_signal_during_prepare_discards_staging(tmp_path: Path, number: int) -> None:
    root = project(tmp_path)
    before = contents(root)
    script = DRIVER.replace(
        "def apply(pending):",
        f"def apply(pending):\n    os.kill(os.getpid(), {number})",
    )
    result = subprocess.run(
        [sys.executable, "-c", script, str(root), "none", "unused", "before"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert contents(root) == before
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


def test_further_signals_are_ignored_until_rollback_finishes(tmp_path: Path) -> None:
    root = project(tmp_path)
    before = contents(root)
    script = DRIVER.replace(
        'fire(target, "before")',
        'if "previous" in Path(source).parts:\n'
        '        os.kill(os.getpid(), signal.SIGTERM)\n    fire(target, "before")',
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            script,
            str(root),
            "term",
            "warehouse_drops.yml",
            "after",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert contents(root) == before
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))
