import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from atomic_support import immutable

from metrics_book.output.dry_run import atomic_applied, files_under

DRIVER = r"""
import os, shutil, signal, sys, threading, time
from pathlib import Path
import typer
from metrics_book.output.dry_run import atomic_applied
from metrics_book.output.result import Result, emit, refusing
root, fault = Path(sys.argv[1]), sys.argv[2]
replace, unlink, rmdir = os.replace, os.unlink, os.rmdir
if fault == "thread":
    # A library thread, like DuckDB's pool, exists before the transaction
    # blocks signals on the main thread, so a signal can arrive through it.
    helper = threading.Thread(target=threading.Event().wait, daemon=True)
    helper.start()

def plan(pending):
    (pending / "a.txt").write_text("new a\n")
    (pending / "b/file.txt").unlink()
    if fault == "parents":
        (pending / "new/nested").mkdir(parents=True)
        (pending / "new/nested/file").write_text("created\n")
    (pending / "z.txt").write_text("new z\n")

def replaced(source, target, *args, **kwargs):
    if Path(target) == root / "z.txt" and fault == "restore":
        Path(source).unlink()
    result = replace(source, target, *args, **kwargs)
    if Path(target) == root / "a.txt" and fault in ("source", "stage"):
        pending = Path(source).parent
        shutil.rmtree(pending if fault == "source" else pending.parent)
    if Path(target) == root / "z.txt" and fault in ("mode", "link", "parents"):
        os.kill(os.getpid(), signal.SIGTERM)
    return result

def deleted(path, *args, **kwargs):
    result = unlink(path, *args, **kwargs)
    if Path(path) == root / "b/file.txt":
        if fault == "restore":
            (root / "b").chmod(0o555)
        if fault == "thread":
            signal.pthread_kill(helper.ident, signal.SIGTERM)
            time.sleep(0.05)
        if fault == "pair":
            previous = signal.pthread_sigmask(
                signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGHUP}
            )
            os.write(int(sys.argv[3]), b"r")
            os.read(int(sys.argv[4]), 1)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous)
    return result

def removed(path, *args, **kwargs):
    result = rmdir(path, *args, **kwargs)
    if Path(path) == root / "b" and fault == "prune":
        os.kill(os.getpid(), signal.SIGTERM)
    return result

os.replace, os.unlink, os.rmdir = replaced, deleted, removed
app = typer.Typer()
@app.command()
@refusing("atomic test")
def command(json_output: bool = False):
    atomic_applied(root, plan, first=("a.txt",), last=("z.txt",))
    emit("atomic test", Result(), json_output=json_output)
app(["--json-output"], prog_name="atomic test")
"""


def make_project(root: Path) -> Path:
    (root / "b").mkdir(parents=True, mode=0o750)
    for name, text in {
        "a.txt": "old a\n",
        "b/file.txt": "old b\n",
        "z.txt": "old z\n",
    }.items():
        (root / name).write_text(text)
    (root / "a.txt").chmod(0o640)
    (root / "b/file.txt").chmod(0o600)
    return root


def snapshot(root: Path) -> dict[str, tuple[bytes, int]]:
    return {
        name: (
            os.readlink(path).encode() if path.is_symlink() else path.read_bytes(),
            path.lstat().st_mode,
        )
        for name, path in files_under(root).items()
    }


def run(root: Path, fault: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", DRIVER, str(root), fault],
        capture_output=True,
        text=True,
        check=False,
    )


def test_unwritable_target_parent_refuses_before_the_first_landing(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    before = snapshot(root)
    (root / "b").chmod(0o555)

    def plan(pending: Path) -> None:
        (pending / "a.txt").write_text("new a\n")
        (pending / "b/file.txt").write_text("new b\n")

    try:
        with pytest.raises(PermissionError) as error:
            atomic_applied(root, plan, first=("a.txt",))
        assert error.value.filename == str(root / "b")
        assert snapshot(root) == before
        assert not tuple((root / ".metrics_book/state").glob("atomic-*"))
    finally:
        (root / "b").chmod(0o750)


def test_failed_restore_keeps_backups_and_continues_restoring_other_names(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    before = snapshot(root)
    result = run(root, "restore")
    try:
        assert result.returncode == 1, result.stderr
        document = json.loads(result.stdout)
        assert document["changed"] == ["b/file.txt"]
        (refusal,) = document["refusals"]
        assert refusal["code"] == "transaction.rollback_failed"
        assert refusal["field"] == str(root / "b/file.txt")
        assert refusal["value"] and refusal["rule"]
        backup = Path(document["backup_directory"])
        assert backup.is_dir() and backup.parent.stat().st_mode & 0o777 == 0o700
        assert str(backup) in refusal["suggestion"]
        assert "cleanup" in refusal["suggestion"]
        assert (root / "a.txt").read_bytes() == before["a.txt"][0]
        assert (root / "z.txt").read_bytes() == before["z.txt"][0]
        # Follow the refusal: restore write permission, then copy the saved file.
        (root / "b").chmod(0o750)
        shutil.copy2(backup / "b/file.txt", root / "b/file.txt", follow_symlinks=False)
        assert snapshot(root) == before
    finally:
        (root / "b").chmod(0o750)


@pytest.mark.parametrize("fault", ["mode", "link", "parents"])
def test_rollback_restores_modes_dangling_links_and_created_parents(
    tmp_path: Path, fault: str
) -> None:
    root = make_project(tmp_path / "project")
    if fault == "link":
        (root / "b/file.txt").unlink()
        (root / "b/file.txt").symlink_to("missing")
    before = snapshot(root)
    result = run(root, fault)
    assert result.returncode != 0, result.stdout
    assert snapshot(root) == before
    assert (root / "b").stat().st_mode & 0o777 == 0o750
    assert not (root / "new").exists()
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


@pytest.mark.parametrize("fault", ["source", "stage"])
def test_missing_planned_write_refuses_instead_of_deleting_its_target(
    tmp_path: Path, fault: str
) -> None:
    root = make_project(tmp_path / "project")
    before = (root / "z.txt").read_bytes()
    result = run(root, fault)
    assert result.returncode != 0, result.stdout
    assert (root / "z.txt").read_bytes() == before
    document = json.loads(result.stdout)
    assert document["refusals"]
    if fault == "source":
        assert snapshot(root) == snapshot(make_project(tmp_path / "clean"))
    else:
        assert document["refusals"][0]["code"] == "transaction.rollback_failed"
        assert "git restore" in document["refusals"][0]["suggestion"]


def test_signal_during_parent_pruning_leaves_a_full_landing_with_nonzero_exit(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    result = run(root, "prune")
    assert result.returncode != 0
    assert (root / "a.txt").read_text() == "new a\n"
    assert (root / "z.txt").read_text() == "new z\n"
    assert not (root / "b").exists()
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


def test_signal_through_another_thread_mid_landing_rolls_back_every_landed_path(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    before = snapshot(root)
    result = run(root, "thread")
    assert result.returncode == 128 + signal.SIGTERM, result.stderr
    assert snapshot(root) == before
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


@pytest.mark.parametrize("gap", [0, 0.0001])
def test_term_then_hup_rolls_back_all_thirty_runs(tmp_path: Path, gap: float) -> None:
    failures = []
    for index in range(30):
        root = make_project(tmp_path / str(index))
        before = snapshot(root)
        ready, ready_write = os.pipe()
        release_read, release = os.pipe()
        child = subprocess.Popen(
            [
                sys.executable,
                "-c",
                DRIVER,
                str(root),
                "pair",
                str(ready_write),
                str(release_read),
            ],
            pass_fds=(ready_write, release_read),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        os.close(ready_write)
        os.close(release_read)
        try:
            assert os.read(ready, 1) == b"r"
            os.kill(child.pid, signal.SIGTERM)
            if gap:
                time.sleep(gap)
            try:
                os.kill(child.pid, signal.SIGHUP)
                os.write(release, b"g")
            except (ProcessLookupError, BrokenPipeError):
                # A process that already rolled back can exit before the second signal.
                assert child.poll() is not None
            output, error = child.communicate(timeout=20)
        finally:
            os.close(ready)
            os.close(release)
        if (
            child.returncode == 0
            or snapshot(root) != before
            or tuple((root / ".metrics_book/state").glob("atomic-*"))
        ):
            failures.append((index, child.returncode, output, error))
    assert not failures, f"{len(failures)}/30 failed to roll back: {failures[:1]}"


def test_cleanup_keeps_personal_and_recent_staging_but_ignores_old_cleanup_errors(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    state = root / ".metrics_book/state"
    notes, recent, old = [
        state / name for name in ("atomic-notes", "atomic-recent12", "atomic-old12345")
    ]
    for folder in (notes, recent, old):
        folder.mkdir(parents=True)
        (folder / "keep").write_text("keep\n")
    old.chmod(0o555)
    past = time.time() - 7200
    os.utime(old, (past, past))
    try:
        with immutable(old):
            atomic_applied(
                root, lambda pending: (pending / "z.txt").write_text("changed\n")
            )
        assert old.exists()
        assert (notes / "keep").read_text() == "keep\n"
        assert (recent / "keep").read_text() == "keep\n"
        assert (root / "z.txt").read_text() == "changed\n"
    finally:
        old.chmod(0o755)


def test_each_transaction_gets_a_fresh_guard_and_restores_signal_state(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "project")
    script = r"""
import json, os, signal, sys
from pathlib import Path
from metrics_book.output.dry_run import atomic_applied
signals = {signal.SIGINT, signal.SIGTERM, signal.SIGHUP}
handlers = {n: signal.getsignal(n) for n in signals}
mask = signal.pthread_sigmask(signal.SIG_BLOCK, set())
codes = []
for number in (signal.SIGTERM, signal.SIGHUP):
    try:
        atomic_applied(Path(sys.argv[1]), lambda pending: os.kill(os.getpid(), number))
    except SystemExit as error:
        codes.append(error.code)
    assert {n: signal.getsignal(n) for n in signals} == handlers
    assert signal.pthread_sigmask(signal.SIG_BLOCK, set()) == mask
print(json.dumps(codes))
"""
    result = subprocess.run(
        [sys.executable, "-c", script, str(root)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == [128 + signal.SIGTERM, 128 + signal.SIGHUP]


def _change_everything(pending: Path) -> None:
    (pending / "a.txt").write_text("new a\n")
    (pending / "a.txt").chmod(0o600)
    (pending / "b/file.txt").unlink()
    (pending / "new/nested").mkdir(parents=True)
    (pending / "new/nested/file").write_text("created\n")


@pytest.mark.parametrize("failure", ["raise", "interrupt"])
def test_a_failing_check_after_landing_restores_bytes_and_modes_under_the_lock(
    tmp_path: Path, failure: str
) -> None:
    root = make_project(tmp_path / "project")
    before = snapshot(root)
    seen: dict[str, object] = {}

    def check() -> None:
        seen["a"] = (root / "a.txt").read_text()
        seen["new"] = (root / "new/nested/file").is_file()
        other = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with pytest.raises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(other)
        if failure == "interrupt":
            os.kill(os.getpid(), signal.SIGINT)
            time.sleep(1)
        raise RuntimeError("check failed")

    expected = SystemExit if failure == "interrupt" else RuntimeError
    with pytest.raises(expected):
        atomic_applied(root, _change_everything, check=check)

    assert seen == {"a": "new a\n", "new": True}
    assert snapshot(root) == before
    assert (root / "b").stat().st_mode & 0o777 == 0o750
    assert not (root / "new").exists()
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


def test_a_passing_check_keeps_the_landing(tmp_path: Path) -> None:
    root = make_project(tmp_path / "project")
    calls = []

    _, changed = atomic_applied(
        root, _change_everything, check=lambda: calls.append("checked")
    )

    assert calls == ["checked"]
    assert set(changed) == {"a.txt", "b/file.txt", "new/nested/file"}
    assert (root / "a.txt").read_text() == "new a\n"
    assert (root / "a.txt").stat().st_mode & 0o777 == 0o600
