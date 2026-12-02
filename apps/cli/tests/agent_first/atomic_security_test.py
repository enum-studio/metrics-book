import os
import time
from pathlib import Path

import pytest

from metrics_book.output.dry_run import atomic_applied
from metrics_book.output.refusal import RefusalError


def files(root: Path) -> dict[str, bytes]:
    return {
        str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()
    }


@pytest.mark.parametrize("name", [".metrics_book", ".metrics_book/state"])
def test_atomic_state_symlink_refuses_before_writing(tmp_path: Path, name: str) -> None:
    root, outside = tmp_path / "project", tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "keep").write_text("outside\n")
    link = root / name
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(outside, target_is_directory=True)
    before = files(outside)
    with pytest.raises(RefusalError) as failure:
        atomic_applied(root, lambda pending: (pending / "new").write_text("new"))
    refusal = failure.value.refusals[0]
    assert refusal.code == "filesystem.error"
    assert refusal.field == str(link)
    assert refusal.value == "symlink"
    assert refusal.rule and refusal.suggestion
    assert not (root / "new").exists()
    assert files(outside) == before
    link.unlink()
    link.mkdir()
    assert atomic_applied(root, lambda pending: (pending / "new").write_text("new"))[
        1
    ] == ("new",)
    assert files(outside) == before


def test_atomic_leftover_symlink_is_unlinked_without_following_it(
    tmp_path: Path,
) -> None:
    root, outside = tmp_path / "project", tmp_path / "outside"
    state = root / ".metrics_book/state"
    state.mkdir(parents=True)
    outside.mkdir()
    (outside / "keep").write_text("outside\n")
    (state / "atomic-abcdefgh").symlink_to(outside, target_is_directory=True)
    abandoned = state / "atomic-ijklmnop"
    abandoned.mkdir(mode=0o700)
    (abandoned / "untrusted").write_bytes(b"\xff")
    past = time.time() - 7200
    for leftover in (state / "atomic-abcdefgh", abandoned):
        os.utime(leftover, (past, past), follow_symlinks=False)
    before = files(outside)
    atomic_applied(root, lambda pending: None)
    assert not tuple(state.glob("atomic-*"))
    assert files(outside) == before
    assert set(tmp_path.iterdir()) == {root, outside}


@pytest.mark.parametrize("directory", [False, True])
def test_atomic_changed_symlink_lands_without_writing_through_it(
    tmp_path: Path, directory: bool
) -> None:
    root, outside = tmp_path / "project", tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    target = outside / "keep"
    target.write_text("outside\n")
    before = files(outside)
    link_to = outside if directory else target

    def apply(pending: Path) -> None:
        (pending / "link").symlink_to(link_to, target_is_directory=directory)

    assert atomic_applied(root, apply)[1] == ("link",)
    assert (root / "link").is_symlink()
    assert (root / "link").readlink() == link_to
    assert files(outside) == before
    assert set(tmp_path.iterdir()) == {root, outside}


@pytest.mark.parametrize("name", ["atomic-notes", "atomic-abcdefgh"])
def test_atomic_cleanup_keeps_personal_notes_and_recent_staging(
    tmp_path: Path, name: str
) -> None:
    root = tmp_path / "project"
    folder = root / ".metrics_book/state" / name
    folder.mkdir(parents=True)
    (folder / "keep").write_text("keep\n")
    before = files(folder)
    if name == "atomic-notes":
        past = time.time() - 7200
        os.utime(folder, (past, past))
    atomic_applied(root, lambda pending: (pending / "new").write_text("new\n"))
    assert files(folder) == before
    assert (root / "new").read_text() == "new\n"


@pytest.mark.parametrize("name", ["atomic-meetings", "atomic-12345678"])
def test_atomic_cleanup_keeps_old_personal_files(tmp_path: Path, name: str) -> None:
    root = tmp_path / "project"
    state = root / ".metrics_book/state"
    state.mkdir(parents=True)
    personal = state / name
    personal.write_text("personal notes\n")
    past = time.time() - 7200
    os.utime(personal, (past, past))
    atomic_applied(root, lambda pending: None)
    assert personal.read_text() == "personal notes\n"
