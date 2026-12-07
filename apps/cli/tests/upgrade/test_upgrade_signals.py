import json
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
import testkit
from upgrade_support import CORE, commit, snapshot

from metrics_book.init.managed_lock import LOCK_PATH

DRIVER = Path(__file__).with_name("upgrade_faults.py")


@pytest.fixture
def stale(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", "core: 0.0.1 # pin"))
    (root / "compose.yml").write_text("stale compose\n")
    (root / "compose.yml").chmod(0o600)
    (root / ".metrics_book/standards/naming.md").write_text("stale naming\n")
    (root / ".metrics_book/stack/monitoring/rules.yml").write_text("stale: rules\n")
    (root / ".metrics_book/standards/retired.md").write_text("retired\n")
    agents = root / "AGENTS.md"
    agents.write_bytes(
        agents.read_bytes().replace(b"Driving `mb`", b"Old driving `mb`") + b"\nOrg\r\n"
    )
    (root / ".metrics_book/standards/python.md").write_text("old python\n")
    shutil.rmtree(root / ".github")
    (root / LOCK_PATH).unlink()
    commit(root)
    return root


def run(root: Path, case: str, number: int = 0) -> dict[str, Any]:
    result = subprocess.run(
        [sys.executable, str(DRIVER), case, str(number)],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
        timeout=30,
    )
    assert result.returncode == 1, (result.stdout, result.stderr)
    assert "Traceback" not in result.stderr
    document = json.loads(result.stdout)
    for refusal in document["refusals"]:
        assert all(
            refusal[key] is not None for key in ("field", "value", "rule", "suggestion")
        )
        assert ".mb-upgrade-" not in refusal["field"]
        assert refusal["field"] != "None"
    assert "CHECK RAN" not in result.stderr
    document["stderr"] = result.stderr
    return document


@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM])
def test_sigclean_finishes_cleanup_and_reports_installed(
    stale: Path, signum: int
) -> None:
    document = run(stale, "sigclean", signum)
    assert document["refusals"][0]["code"] == "upgrade.check_failed"
    assert "mb check --all --json" in document["refusals"][0]["suggestion"]
    assert "compose.yml" in document["changed"]
    assert f"core: {CORE} # pin" in (stale / "stack.yml").read_text()
    assert not (stale / ".metrics_book/standards/retired.md").exists()
    assert (stale / ".github/CODEOWNERS").is_file()
    assert not list(stale.rglob(".mb-upgrade-*"))


@pytest.mark.parametrize("number", [1, 5, 8])
def test_two_pending_signals_install_every_file(stale: Path, number: int) -> None:
    document = run(stale, "two", number)
    refusal = document["refusals"][0]
    assert refusal["code"] == "upgrade.check_failed"
    assert "none was rolled back" in refusal["rule"]
    assert "commit only if it passes" in refusal["suggestion"]
    assert "compose.yml" in document["written"]
    assert "compose.yml" in document["changed"]
    assert f"core: {CORE} # pin" in (stale / "stack.yml").read_text()
    assert "stale" not in (stale / "compose.yml").read_text()
    assert "stale" not in (stale / ".metrics_book/standards/naming.md").read_text()
    assert not (stale / ".metrics_book/standards/retired.md").exists()
    assert not list(stale.rglob(".mb-upgrade-*"))


def test_rb2_retains_each_backup_that_failed_to_restore(stale: Path) -> None:
    document = run(stale, "rb2", 7)
    assert len(document["rollback_errors"]) >= 6
    assert document["changed"]
    backups = list(stale.rglob(".mb-upgrade-*"))
    assert len(backups) == len(document["rollback_errors"])
    assert any(path.read_bytes() == b"retired\n" for path in backups)
    assert "retired.md" in " ".join(document["rollback_errors"])
    assert not (stale / ".github").exists()


@pytest.mark.parametrize("case,number", [("cleanup", 1), ("rollback_cleanup", 2)])
def test_rb2_cleanup_errors_are_collected_per_item(
    stale: Path, case: str, number: int
) -> None:
    document = run(stale, case, number)
    assert document["refusals"][0]["code"] == "filesystem.error"
    assert len(document["cleanup_errors"]) == 1
    assert len(list(stale.rglob(".mb-upgrade-*"))) == 1
    assert document["changed"]


def test_rb2_permissions_keep_rollback_errors_and_recoverable_backups(
    stale: Path,
) -> None:
    try:
        document = run(stale, "permissions")
        assert document["rollback_errors"]
        assert document["cleanup_errors"]
        assert document["changed"]
        standards = stale / ".metrics_book/standards"
        assert any(
            error.startswith(".metrics_book/standards/naming.md: ")
            for error in document["rollback_errors"]
        )
        assert (standards / "naming.md").read_bytes() != b"stale naming\n"
        assert any(
            backup.read_bytes() == b"stale naming\n"
            for backup in standards.glob(".mb-upgrade-*")
        )
    finally:
        (stale / ".metrics_book/standards").chmod(0o755)


@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM])
def test_signal_during_preview_removes_copy_and_emits_json(
    stale: Path, signum: int
) -> None:
    before = snapshot(stale)
    document = run(stale, "preview", signum)
    assert document["changed"] == []
    assert snapshot(stale) == before
    copy = Path(document["stderr"].strip())
    assert not copy.parent.exists()
