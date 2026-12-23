import tarfile
from pathlib import Path

import pytest
from skills_support import LocalUpstream, link, write_archive

from metrics_book.skills import archive as archive_module
from metrics_book.skills.archive import extract_archive
from metrics_book.skills.errors import UnsafeArchiveError

SHA = "a" * 40


def test_a_member_that_climbs_out_is_refused_and_nothing_is_written(
    tmp_path: Path,
) -> None:
    archive = write_archive(
        tmp_path / "evil.tar.gz",
        {"repo-abc/skills/query/SKILL.md": "fine\n", "../../evil/SKILL.md": "bad\n"},
    )
    target = tmp_path / "work" / "target"
    target.mkdir(parents=True)

    with pytest.raises(UnsafeArchiveError, match=r"\.\./\.\./evil/SKILL\.md"):
        extract_archive(archive, target, SHA)

    assert not (tmp_path / "evil").exists()
    assert list(target.iterdir()) == []


def test_a_repository_unpacks_and_the_top_level_directory_is_returned(
    tmp_path: Path,
) -> None:
    archive = write_archive(
        tmp_path / "ok.tar.gz",
        {
            "repo-abc/skills/query/SKILL.md": "query\n",
            "repo-abc/skills/query/alias": link(tarfile.SYMTYPE, "SKILL.md"),
        },
        commit=SHA,
    )

    root = extract_archive(archive, tmp_path / "out", SHA)

    assert root == tmp_path / "out" / "repo-abc"
    assert (root / "skills/query/alias").read_text() == "query\n"


@pytest.mark.parametrize(
    ("members", "reason"),
    [
        ({"/etc/evil": "x"}, "outside the target"),
        ({"repo-abc/a/../../evil": "x"}, "outside the target"),
        (
            {"repo-abc/out": link(tarfile.SYMTYPE, "../../elsewhere")},
            "outside the repository",
        ),
        (
            {"repo-abc/out": link(tarfile.SYMTYPE, "/etc/passwd")},
            "outside the repository",
        ),
        (
            {"repo-abc/out": link(tarfile.LNKTYPE, "other-top/file")},
            "outside the repository",
        ),
        ({"repo-abc/dev": link(tarfile.CHRTYPE, "")}, "not a file, folder or link"),
        ({"repo-abc/a": "x", "second/b": "y"}, "one top-level directory"),
    ],
    ids=[
        "absolute path",
        "dotdot in the middle",
        "symlink climbing out",
        "absolute symlink",
        "hard link outside",
        "device file",
        "two top-level entries",
    ],
)
def test_an_unsafe_archive_is_refused_with_the_reason(
    tmp_path: Path, members: dict[str, str | tarfile.TarInfo], reason: str
) -> None:
    archive = write_archive(tmp_path / "evil.tar.gz", members)

    with pytest.raises(UnsafeArchiveError, match=reason):
        extract_archive(archive, tmp_path / "out", SHA)

    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("repo-abc/a/SKILL.md", "repo-abc/a/skill.md"),
        ("repo-abc/Scripts/one.sh", "repo-abc/scripts/two.sh"),
        ("repo-abc/caf\u00e9.md", "repo-abc/cafe\u0301.md"),
        ("repo-abc/\u1fb7.md", "repo-abc/\u0391\u0342\u0345.md"),
    ],
)
def test_two_names_that_are_one_name_on_a_mac_are_refused(
    tmp_path: Path, first: str, second: str
) -> None:
    archive = write_archive(tmp_path / "a.tar.gz", {first: "x", second: "y"}, SHA)

    with pytest.raises(UnsafeArchiveError, match="are one name on some systems"):
        extract_archive(archive, tmp_path / "target", SHA)

    assert not (tmp_path / "target").exists()


def test_a_name_the_system_refuses_is_an_error_without_the_name(tmp_path: Path) -> None:
    name = "repo-abc/\x1b[2K\n" + "a" * 300
    archive = write_archive(tmp_path / "a.tar.gz", {name: "x"}, SHA)

    with pytest.raises(UnsafeArchiveError) as refused:
        extract_archive(archive, tmp_path / "target", SHA)

    assert str(refused.value).startswith("the archive cannot be unpacked: ")
    assert "\x1b" not in str(refused.value)


def test_an_archive_that_unpacks_too_large_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(archive_module, "MAX_UNPACKED_BYTES", 10)
    archive = write_archive(tmp_path / "big.tar.gz", {"repo-abc/f": "x" * 11})

    with pytest.raises(UnsafeArchiveError, match="unpacks to 11 bytes"):
        extract_archive(archive, tmp_path / "out", SHA)


def test_an_archive_of_another_commit_is_refused_naming_both(tmp_path: Path) -> None:
    upstream = LocalUpstream(tmp_path / "upstream")
    pinned = upstream.commit("owner/repo", {"SKILL.md": "v1\n"})
    served = upstream.commit("owner/repo", {"SKILL.md": "v2\n"})
    archive = tmp_path / "served.tar.gz"
    upstream.download("owner/repo", served, archive)

    with pytest.raises(UnsafeArchiveError, match=rf"{served}.*{pinned}"):
        extract_archive(archive, tmp_path / "out", pinned)

    assert not (tmp_path / "out").exists()


def test_an_archive_that_names_no_commit_is_refused(tmp_path: Path) -> None:
    archive = write_archive(tmp_path / "bare.tar.gz", {"repo-abc/f": "x"})

    with pytest.raises(UnsafeArchiveError, match=f"names no commit.*{SHA}"):
        extract_archive(archive, tmp_path / "out", SHA)


def test_chained_links_never_lead_a_file_out_of_the_folder_it_unpacks_into(
    tmp_path: Path,
) -> None:
    # Each link points inside the repository when read on its own, so the member
    # checks let them through. Followed in turn, the last one leads out of the
    # folder; the extraction filter is what stops that.
    archive = write_archive(
        tmp_path / "chain.tar.gz",
        {
            "repo-abc/a/b": link(tarfile.SYMTYPE, ".."),
            "repo-abc/c": link(tarfile.SYMTYPE, "a/b/.."),
            "repo-abc/d": link(tarfile.SYMTYPE, "c/.."),
            "repo-abc/d/evil.txt": "bad\n",
        },
        commit=SHA,
    )

    extract_archive(archive, tmp_path / "work" / "tree", SHA)

    assert not (tmp_path / "work" / "evil.txt").exists()


def test_a_corrupt_download_is_an_error_not_a_traceback(tmp_path: Path) -> None:
    good = write_archive(tmp_path / "good.tar.gz", {"repo-abc/f": "x" * 5000}, SHA)
    broken = {
        "not a tarball": b"this is not an archive",
        "cut short": good.read_bytes()[:-20],
    }

    for name, content in broken.items():
        archive = tmp_path / f"{name}.tar.gz"
        archive.write_bytes(content)
        with pytest.raises(UnsafeArchiveError, match="cannot be unpacked"):
            extract_archive(archive, tmp_path / "out", SHA)
