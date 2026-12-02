"""What holds when a link appears between mb checking a path and using it: every
open is relative to a folder descriptor and follows no link, a file is checked
from its open descriptor, and a file over its limit is never read."""

import os
import stat
from pathlib import Path

import pytest
from brand_support import make_project, svg, within

from metrics_book.brand import BrandError, assets
from metrics_book.brand.assets import read_folder, read_plain, safe_remove, safe_write
from metrics_book.output import codes

VICTIM_TEXT = "# victim\n"


@pytest.fixture
def victim(tmp_path: Path) -> Path:
    path = tmp_path / "victim" / "rc"
    path.parent.mkdir()
    path.write_text(VICTIM_TEXT)
    return path


def refusal_codes(error: pytest.ExceptionInfo[BrandError]) -> list[str]:
    return [refusal.code for refusal in error.value.refusals]


def test_a_folder_swapped_for_a_link_after_the_check_is_not_written_through(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "acme")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    os.symlink(elsewhere, root / "brand")
    # The path check passes, as it would if the link were put in place after it.
    monkeypatch.setattr(assets, "ensure_inside", lambda *_: None)

    with pytest.raises(BrandError) as raised:
        safe_write(root, root / "brand/logo.svg", b"<svg/>")

    assert refusal_codes(raised) == [codes.SYMLINK]
    assert list(elsewhere.iterdir()) == []


def test_a_folder_swapped_for_a_link_after_the_check_is_not_deleted_through(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "acme")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "logo.svg").write_bytes(svg())
    os.symlink(elsewhere, root / "brand")
    monkeypatch.setattr(assets, "ensure_inside", lambda *_: None)

    with pytest.raises(BrandError) as raised:
        safe_remove(root, root / "brand/logo.svg")

    assert refusal_codes(raised) == [codes.SYMLINK]
    assert (elsewhere / "logo.svg").exists()


def test_safe_write_makes_missing_folders_and_leaves_a_plain_file(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "acme")
    target = root / ".metrics_book/state/brand/preview.html"

    safe_write(root, target, b"<html>")

    assert target.read_bytes() == b"<html>"
    assert stat.S_IMODE(target.stat().st_mode) == 0o644
    assert [p.name for p in target.parent.iterdir()] == ["preview.html"]


def test_a_failed_write_leaves_no_temporary_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "acme")
    (root / "brand").mkdir()

    def broken(*_: object, **__: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", broken)

    with pytest.raises(OSError, match="disk full"):
        safe_write(root, root / "brand/logo.svg", b"<svg/>")

    assert list((root / "brand").iterdir()) == []


def test_a_file_is_opened_without_following_a_link_whatever_lstat_says(
    tmp_path: Path, victim: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    link = tmp_path / "logo.svg"
    os.symlink(victim, link)
    # A check made with lstat, then an open, can be raced; this lstat lies.
    monkeypatch.setattr(Path, "lstat", lambda self: os.stat(victim))

    with pytest.raises(BrandError) as raised:
        read_plain(link, "logo.svg")

    assert refusal_codes(raised) == [codes.SYMLINK]


def test_a_brand_folder_file_that_is_a_link_is_refused_from_the_folder_descriptor(
    tmp_path: Path, victim: Path
) -> None:
    folder = tmp_path / "brand"
    folder.mkdir()
    os.symlink(victim, folder / "mark.svg")

    with pytest.raises(BrandError) as raised:
        read_folder(folder)

    assert refusal_codes(raised) == [codes.SYMLINK]


def test_a_pipe_in_brand_is_refused_and_does_not_wait_for_a_writer(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "brand"
    folder.mkdir()
    os.mkfifo(folder / "logo.svg")

    with within(5), pytest.raises(BrandError) as raised:
        read_folder(folder)

    assert refusal_codes(raised) == [codes.SOURCE_NOT_REGULAR]


@pytest.fixture
def reads(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """The size asked of every os.read while a test runs."""
    asked: list[int] = []
    real = os.read

    def spy(descriptor: int, count: int) -> bytes:
        asked.append(count)
        return real(descriptor, count)

    monkeypatch.setattr(os, "read", spy)
    return asked


@pytest.mark.parametrize(
    ("name", "limit", "code"),
    [
        ("logo.svg", 100_000, codes.SVG_TOO_LARGE),
        ("logo.png", 1_000_000, codes.PNG_TOO_LARGE),
    ],
)
def test_a_file_over_its_limit_is_never_read(
    tmp_path: Path, reads: list[int], name: str, limit: int, code: str
) -> None:
    path = tmp_path / name
    path.write_bytes(bytes(limit + 1))

    with pytest.raises(BrandError) as raised:
        read_plain(path, name)

    assert refusal_codes(raised) == [code]
    assert reads == []


def test_a_file_that_grew_after_its_size_was_read_is_read_only_to_the_limit(
    tmp_path: Path, reads: list[int], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "logo.svg"
    path.write_bytes(bytes(5_000_000))
    real = os.fstat

    def small(descriptor: int) -> os.stat_result:
        status = real(descriptor)
        return os.stat_result((status.st_mode, *status[1:6], 10, *status[7:]))

    monkeypatch.setattr(os, "fstat", small)

    with pytest.raises(BrandError) as raised:
        read_plain(path, "logo.svg")

    assert refusal_codes(raised) == [codes.SVG_TOO_LARGE]
    assert sum(reads) <= 100_001
    assert max(reads) <= 100_001


def test_a_file_within_its_limit_is_read_whole(
    tmp_path: Path, reads: list[int]
) -> None:
    path = tmp_path / "logo.svg"
    path.write_bytes(svg())

    assert read_plain(path, "logo.svg") == svg()
    assert max(reads) <= 100_001
