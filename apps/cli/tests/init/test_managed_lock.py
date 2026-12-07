import hashlib
from pathlib import Path

from metrics_book import __version__
from metrics_book.init import init_project, managed_files
from metrics_book.init.agent_configs import TEMPLATES


def test_missing_managed_lock_is_absent(tmp_path: Path) -> None:
    from metrics_book.init.managed_lock import read_lock

    assert read_lock(tmp_path) is None


def test_init_locks_the_bytes_of_every_generated_agent_config(tmp_path: Path) -> None:
    from metrics_book.init.managed_lock import LOCK_PATH, locked_targets, read_lock

    root = init_project(tmp_path / "acme", "acme").root
    targets = locked_targets()
    assert targets == tuple(
        sorted(
            {".gitignore", ".claude/settings.json", ".claude/launch.json", *TEMPLATES}
        )
    )
    lock = read_lock(root)
    assert lock is not None
    assert lock.core == __version__
    assert lock.files == {
        target: "sha256:" + hashlib.sha256((root / target).read_bytes()).hexdigest()
        for target in targets
    }
    assert LOCK_PATH not in managed_files("acme")
    assert ".github/CODEOWNERS" not in lock.files
    header = (root / LOCK_PATH).read_text().splitlines()[0]
    assert header.startswith("# Written by mb")
    assert "mb upgrade" in header
    assert "changed" in header


def test_write_lock_omits_missing_targets_and_read_keeps_the_original_hash(
    tmp_path: Path,
) -> None:
    from metrics_book.init.managed_lock import ManagedLock, read_lock, write_lock

    target = tmp_path / ".gitignore"
    target.write_bytes(b"original\r\n")
    write_lock(tmp_path, "9.8.7")
    original = "sha256:" + hashlib.sha256(b"original\r\n").hexdigest()
    target.write_text("changed\n")
    assert read_lock(tmp_path) == ManagedLock("9.8.7", {".gitignore": original})
    write_lock(tmp_path, "0.2.0")
    changed = "sha256:" + hashlib.sha256(b"changed\n").hexdigest()
    assert read_lock(tmp_path) == ManagedLock("0.2.0", {".gitignore": changed})
