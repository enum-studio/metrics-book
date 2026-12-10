"""What bootstrap does with run folders a step made under the old marts root.

The old root (mode 3770) let a step create entries of its own there. They stay its
own after the upgrade, and bootstrap runs as the root's owner, which cannot take
them. They are harmless while the kernel refuses a step's hardlink to a file it
neither owns nor can write (`fs.protected_hardlinks`); with that off a step could
link sealed inodes into one, which makes rollback and sync reads refuse."""

import os
from pathlib import Path

import pytest

from metrics_book_runner.store_permissions import (
    refuse_foreign_entries_without_protected_hardlinks as guard,
)


def setting(tmp_path: Path, value: str) -> str:
    path = tmp_path / "protected_hardlinks"
    path.write_text(value)
    return str(path)


@pytest.mark.parametrize("value", ["0\n", "2\n", ""])
def test_foreign_entries_refuse_start_unless_protected_hardlinks_is_one(
    tmp_path: Path, value: str
) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    with pytest.raises(PermissionError, match="protected_hardlinks"):
        guard(str(root), os.getuid() + 1, setting=setting(tmp_path, value))


def test_a_missing_setting_refuses_like_a_zero(tmp_path: Path) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    with pytest.raises(PermissionError, match="protected_hardlinks"):
        guard(
            str(root),
            os.getuid() + 1,
            setting=str(tmp_path / "absent"),
        )


def test_foreign_entries_are_allowed_where_protected_hardlinks_is_one(
    tmp_path: Path,
) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    assert guard(str(root), os.getuid() + 1, setting=setting(tmp_path, "1\n")) == [
        "step_run"
    ]


def test_a_root_the_owner_holds_alone_needs_no_setting(tmp_path: Path) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "mine").mkdir()
    assert guard(str(root), os.getuid(), setting=str(tmp_path / "absent")) == []
