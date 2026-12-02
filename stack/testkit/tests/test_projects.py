import os
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import testkit
from testkit import cache, projects

from metrics_book.init import FIRST_COMMIT_MESSAGE, InitError, make_project
from metrics_book.project import load_project


@pytest.fixture(autouse=True)
def own_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    folder = tmp_path / "cache"
    monkeypatch.setenv("MB_TEST_CACHE", str(folder))
    return folder


def files(root: Path) -> dict[str, tuple[int, bytes]]:
    return {
        str(path.relative_to(root)): (
            stat.S_IMODE(path.stat().st_mode),
            path.read_bytes(),
        )
        for path in sorted(root.rglob("*"))
        if path.is_file() and ".git" not in path.relative_to(root).parts
    }


def test_a_copy_matches_what_mb_init_makes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name, value in testkit.projects.IDENTITY.items():
        monkeypatch.setenv(name, value)
    fresh, _ = make_project(tmp_path / "fresh" / "acme", "acme", code_owner="@x")
    copied = testkit.project(tmp_path / "copy", code_owner="@x")
    assert files(copied) == files(fresh.root)
    log = subprocess.run(
        ["git", "log", "--format=%s"],
        cwd=copied,
        capture_output=True,
        text=True,
        check=True,
    )
    assert log.stdout.strip() == FIRST_COMMIT_MESSAGE


def test_inside_a_repository_the_copy_has_no_git_of_its_own(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q", str(tmp_path / "outer")], check=True)
    copied = testkit.project(tmp_path / "outer" / "acme")
    assert not (copied / ".git").exists()
    assert (testkit.project(tmp_path / "alone") / ".git").is_dir()


def test_own_repository_keeps_the_copys_git_inside_another(tmp_path: Path) -> None:
    subprocess.run(["git", "init", "-q", str(tmp_path / "outer")], check=True)
    copied = testkit.project(tmp_path / "outer" / "acme", own_repository=True)
    top = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=copied,
        capture_output=True,
        text=True,
        check=True,
    )
    assert Path(top.stdout.strip()) == copied.resolve()


def test_a_template_install_is_left_uncommitted(tmp_path: Path) -> None:
    copied = testkit.project(tmp_path / "shop", template="ecommerce")
    assert (copied / "templates.lock.yml").is_file()
    status = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=copied,
        capture_output=True,
        text=True,
        check=True,
    )
    assert "templates.lock.yml" in status.stdout


def test_a_failed_build_leaves_no_ready_entry(own_cache: Path) -> None:
    def broken(folder: Path) -> None:
        (folder / "half").write_text("x")
        raise RuntimeError("build failed")

    with pytest.raises(RuntimeError):
        cache.entry("probe", "k", broken)
    rebuilt = cache.entry("probe", "k", lambda folder: (folder / "ok").write_text("y"))
    assert sorted(path.name for path in rebuilt.iterdir()) == ["ok"]


def test_a_non_empty_destination_is_refused(tmp_path: Path) -> None:
    (tmp_path / "busy").mkdir()
    (tmp_path / "busy" / "file").write_text("x")
    with pytest.raises(InitError, match="not empty"):
        testkit.project(tmp_path / "busy")


def test_copies_are_independent_and_each_key_builds_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    builds: list[str] = []
    real = projects.make_project

    def counted(path: Path, name: str, **options: str) -> object:
        builds.append(name)
        return real(path, name, **options)

    monkeypatch.setattr(projects, "make_project", counted)
    first = testkit.project(tmp_path / "one")
    (first / "stack.yml").write_text("changed\n")
    second = testkit.project(tmp_path / "two")
    assert (second / "stack.yml").read_text() != "changed\n"
    testkit.project(tmp_path / "three", "other")
    testkit.project(tmp_path / "four", code_owner="@someone")
    assert builds == ["acme", "other", "acme"]


def test_a_cache_inside_a_repository_still_gives_the_project_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    checkout = tmp_path / "checkout"
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    monkeypatch.setenv("MB_TEST_CACHE", str(checkout / ".metrics_book/state/test"))
    copied = testkit.project(tmp_path / "alone")
    log = subprocess.run(
        ["git", "log", "--format=%s"],
        cwd=copied,
        capture_output=True,
        text=True,
        check=True,
    )
    assert log.stdout.strip() == FIRST_COMMIT_MESSAGE


def test_a_build_from_a_git_hook_leaves_the_outer_index_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    outer = tmp_path / "outer"
    subprocess.run(["git", "init", "-q", str(outer)], check=True)
    (outer / "kept.txt").write_text("x")
    subprocess.run(["git", "-C", str(outer), "add", "kept.txt"], check=True)
    index = outer / ".git/index"
    before = index.read_bytes()
    monkeypatch.setenv("GIT_INDEX_FILE", str(index))
    copied = testkit.project(tmp_path / "alone")
    monkeypatch.delenv("GIT_INDEX_FILE")
    assert index.read_bytes() == before
    tracked = subprocess.run(
        ["git", "ls-files"], cwd=copied, capture_output=True, text=True, check=True
    )
    assert "kept.txt" not in tracked.stdout.split()
    assert "stack.yml" in tracked.stdout.split()


def test_an_unknown_template_folder_is_refused(tmp_path: Path) -> None:
    with pytest.raises(InitError, match="no template folder"):
        testkit.project(tmp_path / "shop", template="no_such_template")


def test_threads_wait_for_one_build(own_cache: Path) -> None:
    builds: list[int] = []
    errors: list[BaseException] = []
    start = threading.Barrier(4)

    def build(folder: Path) -> None:
        builds.append(1)
        time.sleep(0.5)
        (folder / "made").write_text("x")

    def call() -> None:
        start.wait()
        try:
            assert (cache.entry("probe", "k", build) / "made").read_text() == "x"
        except BaseException as error:
            errors.append(error)

    threads = [threading.Thread(target=call) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    assert builds == [1]


PROCESS = """
import sys, time
from pathlib import Path
from testkit import cache, projects
def build(folder):
    with open(sys.argv[1], "a") as log:
        log.write("built\\n")
    time.sleep(1)
    (folder / "made").write_text("x")
print((cache.entry("probe", "k", build) / "made").read_text())
"""


def test_processes_wait_for_one_build(tmp_path: Path) -> None:
    log = tmp_path / "builds.log"
    children = [
        subprocess.Popen(
            [sys.executable, "-c", PROCESS, str(log)],
            stdout=subprocess.PIPE,
            text=True,
            env={**os.environ, "PYTHONPATH": str(Path(cache.__file__).parents[1])},
        )
        for _ in range(3)
    ]
    outputs = [child.communicate(timeout=60)[0] for child in children]
    assert [child.returncode for child in children] == [0, 0, 0]
    assert outputs == ["x\n"] * 3
    assert log.read_text() == "built\n"


def git(root: Path, *arguments: str) -> str:
    return subprocess.check_output(["git", *arguments], cwd=root, text=True).strip()


def test_project_copies_equal_fresh_projects_and_share_no_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name, value in {**projects.GIT_ENVIRONMENT, **projects.IDENTITY}.items():
        monkeypatch.setenv(name, value)
    # Snapshots name a real code owner, which mb check requires (205a4065).
    fresh = make_project(
        tmp_path / "fresh", "snapshot_test", code_owner="@test-operator"
    )[0].root
    first = testkit.project(tmp_path / "first", "snapshot_test")
    second = testkit.project(tmp_path / "second", "snapshot_test")
    assert files(first) == files(second) == files(fresh)
    for root in (first, second):
        assert load_project(root).root == root.resolve()
        assert git(root, "rev-parse", "--show-toplevel") == str(root.resolve())
        assert git(root, "rev-parse", "--absolute-git-dir") == str(root / ".git")
        assert git(root, "config", "--local", "--list") == git(
            fresh, "config", "--local", "--list"
        )
        assert git(root, "rev-parse", "HEAD^{tree}") == git(
            fresh, "rev-parse", "HEAD^{tree}"
        )
        assert git(root, "status", "--porcelain") == ""
    (first / "stack.yml").write_text("changed")
    git(first, "config", "snapshot.changed", "true")
    git(first, "add", "stack.yml")
    git(first, "commit", "-qm", "Change one copy")
    assert files(second) == files(fresh)
    assert git(first, "rev-parse", "HEAD") != git(second, "rev-parse", "HEAD")
    assert git(second, "config", "--local", "--list") == git(
        fresh, "config", "--local", "--list"
    )
    third = testkit.project(tmp_path / "third", "snapshot_test")
    assert files(third) == files(fresh)
    assert git(third, "rev-parse", "HEAD") == git(second, "rev-parse", "HEAD")
    other = testkit.project(tmp_path / "other", "another_name")
    assert load_project(other).stack.name == "another_name"


def test_nested_copy_preserves_the_enclosing_repository(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "outer", "outer")
    child = testkit.project(root / "nested", "inner")
    assert not (child / ".git").exists()
    assert git(child, "rev-parse", "--show-toplevel") == str(root)
    assert load_project(child).stack.name == "inner"


def test_copy_preserves_an_empty_destination_mode(tmp_path: Path) -> None:
    tmp_path.chmod(0o700)
    testkit.project(tmp_path, "existing")
    assert stat.S_IMODE(tmp_path.stat().st_mode) == 0o700
