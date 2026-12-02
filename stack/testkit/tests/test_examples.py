import subprocess
from pathlib import Path

import pytest
import testkit
from testkit.cache import CHECKOUT


def tracked() -> set[str]:
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=CHECKOUT / "examples/ecommerce",
        capture_output=True,
        check=True,
    ).stdout.decode()
    return {name for name in listed.split("\0") if name}


def test_the_copy_holds_what_git_sees_and_nothing_else(tmp_path: Path) -> None:
    copied = testkit.example(tmp_path / "project")
    names = {
        path.relative_to(copied).as_posix()
        for path in copied.rglob("*")
        if path.is_file()
    }
    present = {
        name for name in tracked() if (CHECKOUT / "examples/ecommerce" / name).exists()
    }
    assert names == present
    assert "stack.yml" in names
    assert not (copied / ".git").exists()
    assert (copied / "stack.yml").read_bytes() == (
        CHECKOUT / "examples/ecommerce/stack.yml"
    ).read_bytes()


def test_a_non_empty_destination_is_refused(tmp_path: Path) -> None:
    (tmp_path / "project").mkdir()
    (tmp_path / "project/kept").write_text("x")
    with pytest.raises(FileExistsError):
        testkit.example(tmp_path / "project")
    assert (tmp_path / "project/kept").read_text() == "x"
