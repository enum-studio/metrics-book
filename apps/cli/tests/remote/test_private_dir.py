import errno
import os
from pathlib import Path

import pytest

from metrics_book.output.refusal import RefusalError
from metrics_book.remote.private_dir import open_private_dir


def _target(name: str = "key.json") -> Path:
    return Path.home() / ".config" / "mb" / "keys" / "origin" / name


@pytest.mark.parametrize("mask", [0o000, 0o777])
def test_created_private_tree_is_0700_for_any_umask(mask: int) -> None:
    path = _target()
    previous = os.umask(mask)
    try:
        with open_private_dir(path, create=True) as (directory, tightened):
            assert tightened == ()
            assert os.fstat(directory).st_mode & 0o777 == 0o700
    finally:
        os.umask(previous)
    for ancestor in path.parents:
        if ancestor == Path.home() / ".config":
            break
        if ancestor != Path.home():
            assert ancestor.stat().st_mode & 0o777 == 0o700


def test_existing_private_directories_are_tightened_and_reported() -> None:
    path = _target()
    root = Path.home() / ".config" / "mb"
    keys = root / "keys"
    keys.mkdir(parents=True, mode=0o700)
    root.chmod(0o755)
    keys.chmod(0o755)
    with open_private_dir(path, create=True) as (_, tightened):
        assert tightened == (root, keys)
    assert root.stat().st_mode & 0o777 == 0o700
    assert keys.stat().st_mode & 0o777 == 0o700
    assert path.parent.stat().st_mode & 0o777 == 0o700


def test_failed_write_removes_directories_created_by_call() -> None:
    path = _target()
    with pytest.raises(RuntimeError), open_private_dir(path, create=True):
        raise RuntimeError("synthetic write failure")
    assert not (Path.home() / ".config" / "mb").exists()


def test_caller_os_error_is_not_reported_as_a_path_refusal() -> None:
    path = _target()
    with pytest.raises(OSError) as raised, open_private_dir(path, create=True):
        raise OSError(28, "No space left on device")
    assert not isinstance(raised.value, RefusalError)
    assert raised.value.errno == 28


def test_failed_write_keeps_a_created_directory_it_wrote_into() -> None:
    path = _target()
    with (
        pytest.raises(RuntimeError, match="synthetic"),
        open_private_dir(path, create=True) as (directory, _),
    ):
        os.close(os.open("lock", os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=directory))
        raise RuntimeError("synthetic write failure")
    assert (path.parent / "lock").exists()


def test_tightening_is_not_rolled_back_when_caller_fails() -> None:
    path = _target()
    root = Path.home() / ".config" / "mb"
    root.mkdir(parents=True, mode=0o700)
    root.chmod(0o755)
    with (
        pytest.raises(RuntimeError),
        open_private_dir(path, create=True) as (
            _,
            tightened,
        ),
    ):
        assert tightened == (root,)
        raise RuntimeError("synthetic write failure")
    assert root.stat().st_mode & 0o777 == 0o700
    assert not (root / "keys").exists()


def test_wide_private_directory_is_not_changed_on_read() -> None:
    path = _target()
    root = Path.home() / ".config" / "mb"
    root.mkdir(parents=True, mode=0o700)
    root.chmod(0o755)
    with pytest.raises(RefusalError), open_private_dir(path, create=False):
        raise AssertionError("unsafe directory should refuse before yield")
    assert root.stat().st_mode & 0o777 == 0o755


def test_other_owner_private_directory_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = _target()
    root = Path.home() / ".config" / "mb"
    root.mkdir(parents=True, mode=0o700)
    owner = root.stat().st_uid
    monkeypatch.setattr(os, "getuid", lambda: owner + 1)
    with pytest.raises(RefusalError), open_private_dir(path, create=True):
        raise AssertionError("directory with another owner must refuse")
    assert not (root / "keys").exists()


def test_directory_outside_private_tree_is_never_tightened() -> None:
    directory = Path.home() / "external"
    directory.mkdir(mode=0o755)
    directory.chmod(0o755)
    with open_private_dir(directory / "key.json", create=True) as (_, tightened):
        assert tightened == ()
    assert directory.stat().st_mode & 0o777 == 0o755


@pytest.mark.parametrize("traversal", [False, True])
def test_relative_and_parent_traversal_paths_are_refused(traversal: bool) -> None:
    path = (
        Path.home() / ".." / "outside" / "key.json"
        if traversal
        else Path("relative/key.json")
    )
    with pytest.raises(RefusalError), open_private_dir(path, create=True):
        raise AssertionError("unsafe path must refuse")


def test_parent_symlink_is_refused() -> None:
    root = Path.home() / "project"
    root.mkdir()
    link = Path.home() / "project-link"
    link.symlink_to(root, target_is_directory=True)
    with pytest.raises(RefusalError), open_private_dir(link / "key.json", create=True):
        raise AssertionError("parent symlink must refuse")


@pytest.mark.parametrize("marker", [".git", "stack.yml"])
def test_project_ancestors_are_refused(marker: str) -> None:
    root = Path.home() / "project"
    root.mkdir()
    marker_path = root / marker
    if marker == ".git":
        marker_path.mkdir()
    else:
        marker_path.touch()
    with pytest.raises(RefusalError), open_private_dir(root / "key.json", create=True):
        raise AssertionError("project ancestor must refuse")


def test_link_below_root_is_refused() -> None:
    real = Path.home() / "real"
    real.mkdir()
    (Path.home() / "link").symlink_to(real, target_is_directory=True)
    with (
        pytest.raises(RefusalError),
        open_private_dir(
            Path.home() / "link" / "key.json",
            create=True,
            refuse_projects=False,
            root=Path.home(),
        ),
    ):
        raise AssertionError("a link below root must refuse")


def test_disk_full_during_walk_below_root_is_not_a_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def full(*_: object, **__: object) -> None:
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(os, "mkdir", full)
    with (
        pytest.raises(OSError) as raised,
        open_private_dir(
            Path.home() / "a" / "key.json",
            create=True,
            refuse_projects=False,
            root=Path.home(),
        ),
    ):
        raise AssertionError("a full disk must fail the walk")
    assert not isinstance(raised.value, RefusalError)
    assert raised.value.errno == errno.ENOSPC


def test_root_cannot_combine_with_project_refusal() -> None:
    with (
        pytest.raises(RefusalError),
        open_private_dir(_target(), create=True, root=Path.home()),
    ):
        raise AssertionError("root with refuse_projects must refuse")


def test_missing_root_is_a_refusal_not_a_raw_error() -> None:
    root = Path.home() / "absent"
    with (
        pytest.raises(RefusalError),
        open_private_dir(
            root / "key.json", create=True, refuse_projects=False, root=root
        ),
    ):
        raise AssertionError("a missing root must refuse")
