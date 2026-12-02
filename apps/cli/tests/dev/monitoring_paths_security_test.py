import json
import os
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest
import testkit

from metrics_book import __version__
from metrics_book.commands.dev import stack_refused
from metrics_book.dev import DevError
from metrics_book.monitoring_paths import (
    MONITORING,
    MonitoringBindError,
    check_bind_directories,
    create_textfiles_bind,
)
from metrics_book.project import ProjectError

HOST_FILES = (
    "metrics_book_host.prom",
    "metrics_book_host_status.prom",
    "metrics_book_host_usage.prom",
)


def test_monitoring_bind_accepts_collector_outputs(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    for name in (*HOST_FILES, ".inventory-a0_b1234"):
        (root / MONITORING / "textfiles" / name).write_text("sample_metric 1\n")
    (root / MONITORING / "textfiles" / HOST_FILES[0]).write_bytes(b"x" * (1024 * 1024))
    check_bind_directories(root)


@pytest.mark.parametrize("directory", ["filesystem", "textfiles"])
@pytest.mark.parametrize(
    ("entry", "kind"),
    [("foreign.prom", "file")]
    + [(name, kind) for name in HOST_FILES for kind in ("directory", "symlink")],
)
def test_monitoring_bind_refuses_unsafe_entries(
    tmp_path: Path, directory: str, entry: str, kind: str
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    path = root / MONITORING / directory / entry
    if kind == "directory":
        path.mkdir()
    elif kind == "symlink":
        path.symlink_to(tmp_path / "missing")
    else:
        path.write_text("sample_metric 1\n")
    with pytest.raises(ProjectError):
        check_bind_directories(root)
    if directory == "filesystem":
        folder = root / MONITORING / "textfiles"
        (folder / ".gitkeep").unlink()
        folder.rmdir()
        with pytest.raises(ProjectError):
            check_bind_directories(root, create_textfiles=True)
        assert not folder.exists()


def test_monitoring_startup_requires_the_textfiles_bind(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    path = root / MONITORING / "textfiles"
    (path / ".gitkeep").unlink()
    path.rmdir()
    with pytest.raises(MonitoringBindError) as caught:
        check_bind_directories(root)
    assert "remove" not in caught.value.refusals[0].suggestion
    check_bind_directories(root, require_textfiles=False)
    path.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ProjectError):
        check_bind_directories(root, create_textfiles=True)
    assert not (tmp_path / ".gitkeep").exists()


def test_monitoring_startup_repairs_a_fresh_clone(tmp_path: Path) -> None:
    source = testkit.project(tmp_path / "source", "monitoring_fixture")
    subprocess.run(["git", "init", "--quiet"], cwd=source, check=True)
    subprocess.run(["git", "add", "."], cwd=source, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "--allow-empty", "-m", "Create the fixture"],
        cwd=source,
        check=True,
    )
    root = tmp_path / "clone"
    subprocess.run(["git", "clone", "--quiet", str(source), str(root)], check=True)
    marker = root / MONITORING / "textfiles/.gitkeep"
    assert not marker.exists()
    with pytest.raises(ProjectError):
        check_bind_directories(root)
    assert check_bind_directories(root, create_textfiles=True) == (
        str(MONITORING / "textfiles"),
        str(MONITORING / "textfiles/.gitkeep"),
    )
    assert check_bind_directories(root, create_textfiles=True) == ()
    assert marker.read_bytes() == b""
    check_bind_directories(root)


@pytest.mark.parametrize("entry", [*HOST_FILES, ".gitkeep", ".inventory-a0_b1234"])
@pytest.mark.parametrize("attack", ["hardlink", "oversized"])
def test_monitoring_entries_require_one_link_and_bounded_size(
    tmp_path: Path, entry: str, attack: str
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    path = root / MONITORING / "textfiles" / entry
    path.unlink(missing_ok=True)
    if attack == "hardlink":
        source = tmp_path / "source"
        source.write_text("")
        path.hardlink_to(source)
    else:
        path.write_bytes(b"x" * (1024 * 1024 + 1))
    with pytest.raises(ProjectError):
        check_bind_directories(root)


@pytest.mark.parametrize("entry", HOST_FILES)
def test_filesystem_bind_refuses_regular_collector_names(
    tmp_path: Path, entry: str
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    (root / MONITORING / "filesystem" / entry).touch()
    with pytest.raises(ProjectError):
        check_bind_directories(root)


@pytest.mark.parametrize("kind", ["directory", "symlink"])
def test_collector_temp_names_refuse_links_and_directories(
    tmp_path: Path, kind: str
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    path = root / MONITORING / "textfiles/.inventory-a0_b1234"
    if kind == "directory":
        path.mkdir()
    else:
        path.symlink_to(tmp_path / "missing")
    with pytest.raises(ProjectError):
        check_bind_directories(root)


def test_monitoring_bind_refusal_names_the_entry_and_allowed_files(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    entry = MONITORING / "textfiles/foreign.prom"
    (root / entry).touch()
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--with-monitoring",
            "--json",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["value"] == str(entry)
    assert all(
        name in refusal["rule"] for name in (*HOST_FILES, ".gitkeep", ".inventory-")
    )
    assert f"remove {entry}" in refusal["suggestion"]


def test_read_only_monitoring_accepts_another_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    monkeypatch.setattr(os, "getuid", lambda: root.stat().st_uid + 1)
    check_bind_directories(root)
    with pytest.raises(MonitoringBindError) as caught:
        check_bind_directories(root, create_textfiles=True)
    assert "run as the owner or fix ownership" in caught.value.refusals[0].suggestion


@pytest.mark.parametrize("depth", range(5))
def test_monitoring_walk_refuses_a_foreign_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, depth: int
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    marker = root / MONITORING / "textfiles/.gitkeep"
    marker.unlink()
    uid = root.stat().st_uid
    owners = iter([uid] * depth + [uid + 1])
    monkeypatch.setattr(os, "getuid", lambda: next(owners))
    with pytest.raises(MonitoringBindError) as caught:
        create_textfiles_bind(root)
    expected = Path(*(MONITORING / "textfiles").parts[:depth])
    assert caught.value.refusals[0].value == str(expected)
    assert not marker.exists()


def test_monitoring_startup_refuses_a_foreign_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    monkeypatch.setattr(os, "getuid", lambda: root.stat().st_uid + 1)
    with pytest.raises(MonitoringBindError) as caught:
        check_bind_directories(root, create_textfiles=True)
    assert caught.value.refusals[0].value == str(MONITORING / "filesystem/.gitkeep")
    assert not folder.exists()


@pytest.mark.parametrize("attack", ["root", "marker", "ancestor"])
def test_monitoring_creation_does_not_follow_links(tmp_path: Path, attack: str) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    marker = root / MONITORING / "textfiles/.gitkeep"
    marker.unlink()
    target = tmp_path / "outside"
    if attack == "marker":
        marker.symlink_to(target)
        failed = marker
    elif attack == "root":
        target.symlink_to(root, target_is_directory=True)
        root, failed = target, target
    else:
        folder = root / MONITORING / "textfiles"
        folder.rmdir()
        folder.symlink_to(tmp_path, target_is_directory=True)
        failed = folder
    with pytest.raises(MonitoringBindError) as caught:
        if attack == "marker":
            check_bind_directories(root, create_textfiles=True)
        else:
            create_textfiles_bind(root)
    assert caught.value.refusals[0].value == str(failed.relative_to(root))
    if attack != "marker":
        assert "real directory without symlinks" in caught.value.refusals[0].suggestion
    assert not (target if attack == "marker" else marker).exists()


@pytest.mark.parametrize("mask", [0o077, 0o000])
def test_created_monitoring_modes_ignore_umask(
    tmp_path: Path, mask: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    chmod = os.fchmod

    def marker_only(descriptor: int, mode: int) -> None:
        assert mode == 0o644, "Never chmod a directory that may have been swapped"
        chmod(descriptor, mode)

    monkeypatch.setattr(os, "fchmod", marker_only)
    previous = os.umask(mask)
    try:
        check_bind_directories(root, create_textfiles=True)
    finally:
        os.umask(previous)
    assert folder.stat().st_mode & 0o777 == 0o755
    assert (folder / ".gitkeep").stat().st_mode & 0o777 == 0o644


def test_swapped_nonempty_directory_keeps_its_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    sibling = folder.with_name("sibling")
    sibling.mkdir(mode=0o700)
    (sibling / "existing").write_text("untouched")
    mkdir = os.mkdir

    def swap(path: str, mode: int, *, dir_fd: int) -> None:
        mkdir(path, mode, dir_fd=dir_fd)
        os.rename("textfiles", "created", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.rename("sibling", "textfiles", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)

    monkeypatch.setattr(os, "mkdir", swap)
    with pytest.raises(MonitoringBindError) as caught:
        create_textfiles_bind(root)
    assert folder.stat().st_mode & 0o777 == 0o700
    assert (folder / "existing").read_text() == "untouched"
    assert str(MONITORING / "textfiles") in caught.value.changed


def test_marker_failure_reports_the_created_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    chmod = os.fchmod

    def fail_marker(descriptor: int, mode: int) -> None:
        if mode == 0o644:
            raise PermissionError("marker mode refused")
        chmod(descriptor, mode)

    monkeypatch.setattr(os, "fchmod", fail_marker)
    with pytest.raises(MonitoringBindError) as caught:
        check_bind_directories(root, create_textfiles=True)
    assert caught.value.changed == (
        str(MONITORING / "textfiles"),
        str(MONITORING / "textfiles/.gitkeep"),
    )


def test_bind_validation_reports_a_created_marker(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    (folder / "foreign").touch()
    with pytest.raises(MonitoringBindError) as caught:
        check_bind_directories(root, create_textfiles=True)
    assert caught.value.changed == (str(MONITORING / "textfiles/.gitkeep"),)


def test_invalid_monitoring_settings_leave_no_new_bind(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    stack = root / "stack.yml"
    stack.write_text(
        stack.read_text()
        + "\nmonitoring:\n  traefik_metrics_url: http://example.invalid/?x=1\n"
    )
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--with-monitoring",
            "--json",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "dev.refused"
    assert "monitoring_setting_invalid" in refusal["rule"]
    assert not folder.exists()


def test_later_startup_refusal_reports_created_binds(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    root = testkit.project(tmp_path / "project", "monitoring_fixture")
    folder = root / MONITORING / "textfiles"
    (folder / ".gitkeep").unlink()
    folder.rmdir()
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {__version__}", "core: 99.0.0"))
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--with-monitoring",
            "--json",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "build.core_version_mismatch"
    assert document["changed"] == [
        str(MONITORING / "textfiles"),
        str(MONITORING / "textfiles/.gitkeep"),
    ]


def test_plain_startup_refusal_preserves_created_paths() -> None:
    error = DevError("startup refused")
    error.changed = (str(MONITORING / "textfiles"),)
    assert stack_refused(error).changed == error.changed
