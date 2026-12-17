import subprocess
from pathlib import Path

import pytest
from cli_support import Repository

from metrics_book.checks.builtin import is_linted_dbt_sql
from metrics_book.checks.changes import (
    ChangesError,
    all_files,
    changed_files,
    staged_files,
)


def test_changed_files_are_those_differing_from_the_merge_base_with_main(
    repository: Repository,
) -> None:
    repository.write("kept.py")
    repository.write("removed.py")
    repository.write("edited.py", "before\n")
    repository.commit("more files on main")
    repository.git("switch", "--quiet", "--create", "task")
    repository.write("added.py")
    repository.write("edited.py", "after\n")
    repository.git("rm", "--quiet", "removed.py")
    repository.commit("the task's own commit")
    repository.write("untracked.py")
    repository.write("kept.py", "edited after the commit\n")

    assert sorted(changed_files(repository.root)) == [
        Path(name)
        for name in ("added.py", "edited.py", "kept.py", "removed.py", "untracked.py")
    ]


def test_a_file_changed_on_main_since_the_branch_left_it_is_not_ours(
    repository: Repository,
) -> None:
    repository.git("switch", "--quiet", "--create", "task")
    repository.git("switch", "--quiet", "main")
    repository.write("someone_elses.py")
    repository.commit("main moves on")
    repository.git("switch", "--quiet", "task")
    repository.write("mine.py")
    repository.commit("mine")

    assert changed_files(repository.root) == [Path("mine.py")]


@pytest.mark.parametrize("merged_on", ["main", "phase"])
def test_a_run_at_a_merge_on_main_counts_both_sides_since_they_parted(
    repository: Repository, merged_on: str
) -> None:
    # A detached checkout at a main SHA is the merge gate's run. Git does not
    # record which parent was main: a maintainer merges a phase on main,
    # while a phase that merged main first is fast-forwarded to.
    repository.git("switch", "--quiet", "--create", "phase")
    repository.write("mine.py")
    repository.commit("mine")
    repository.git("switch", "--quiet", "main")
    repository.write("someone_elses.py")
    repository.commit("main moves on")
    other = "main" if merged_on == "phase" else "phase"
    repository.git("switch", "--quiet", merged_on)
    repository.git("merge", "--quiet", "--no-ff", "--no-edit", other)
    repository.git("switch", "--quiet", "main")
    repository.git("merge", "--quiet", "--ff-only", "phase")
    repository.git("switch", "--quiet", "--detach")

    assert sorted(changed_files(repository.root)) == [
        Path("mine.py"),
        Path("someone_elses.py"),
    ]


def test_a_detached_run_at_origin_main_ignores_a_stale_local_main(
    repository: Repository,
) -> None:
    start = repository.git("rev-parse", "HEAD").strip()
    repository.write("earlier.py")
    repository.commit("earlier")
    repository.write("squashed.py")
    repository.commit("squash merge")
    repository.git("update-ref", "refs/remotes/origin/main", "HEAD")
    repository.git("switch", "--quiet", "--detach")
    repository.git("branch", "--force", "main", start)
    repository.write("untracked.py")

    assert sorted(changed_files(repository.root)) == [
        Path("squashed.py"),
        Path("untracked.py"),
    ]


@pytest.mark.parametrize("behind", ["refs/heads/main", "refs/remotes/origin/main"])
def test_a_branch_is_measured_from_whichever_main_is_closer(
    repository: Repository, behind: str
) -> None:
    # The branch starts at the newer of the two, so what landed between them is
    # someone else's, whichever ref stayed behind.
    start = repository.git("rev-parse", "HEAD").strip()
    repository.write("someone_elses.py")
    repository.commit("main moves on")
    repository.git("update-ref", "refs/remotes/origin/main", "HEAD")
    repository.git("switch", "--quiet", "--create", "task")
    repository.git("update-ref", behind, start)
    repository.write("mine.py")
    repository.commit("mine")

    assert changed_files(repository.root) == [Path("mine.py")]


def test_a_branch_that_merged_origin_main_in_ignores_a_stale_local_main(
    repository: Repository,
) -> None:
    repository.git("switch", "--quiet", "--create", "task")
    repository.write("mine.py")
    repository.commit("mine")
    repository.git("switch", "--quiet", "--create", "landed", "main")
    repository.write("someone_elses.py")
    repository.commit("origin's main moves on")
    repository.git("update-ref", "refs/remotes/origin/main", "HEAD")
    repository.git("switch", "--quiet", "task")
    repository.git("merge", "--quiet", "--no-ff", "--no-edit", "origin/main")

    assert changed_files(repository.root) == [Path("mine.py")]


@pytest.mark.parametrize("only", ["refs/heads/main", "refs/remotes/origin/main"])
def test_a_branch_is_measured_from_the_only_main_there_is(
    repository: Repository, only: str
) -> None:
    repository.git("switch", "--quiet", "--create", "task")
    repository.git("branch", "--delete", "--force", "main")
    repository.git("update-ref", only, "HEAD")
    repository.write("mine.py")
    repository.commit("mine")

    assert changed_files(repository.root) == [Path("mine.py")]


def test_work_on_branch_main_counts_only_what_is_not_committed(
    repository: Repository,
) -> None:
    repository.write("committed.py")
    repository.commit("committed on main")
    repository.write("uncommitted.py")

    assert changed_files(repository.root) == [Path("uncommitted.py")]


def test_a_detached_root_commit_landed_every_file(
    repository: Repository,
) -> None:
    repository.git("switch", "--quiet", "--detach")

    assert changed_files(repository.root) == [Path("README.md")]


def test_a_repository_with_no_commit_yet_changed_every_file(
    tmp_path: Path,
) -> None:
    # mb init leaves its project so when Git has no identity to commit as.
    repository = Repository(tmp_path)
    repository.write("stack.yml")
    repository.write("transform/dbt_project.yml")
    repository.write("staged.py")
    repository.git("add", "staged.py")

    assert sorted(changed_files(tmp_path)) == [
        Path("stack.yml"),
        Path("staged.py"),
        Path("transform/dbt_project.yml"),
    ]


def test_a_shallow_detached_run_fails_instead_of_selecting_nothing(
    repository: Repository, tmp_path_factory: pytest.TempPathFactory
) -> None:
    repository.write("later.py")
    repository.commit("later")
    clone = tmp_path_factory.mktemp("shallow") / "clone"
    repository.git(
        "clone", "--quiet", "--depth=1", f"file://{repository.root}", str(clone)
    )
    repository.git("-C", str(clone), "switch", "--quiet", "--detach")

    with pytest.raises(ChangesError, match="shallow checkout"):
        changed_files(clone)


def test_a_gate_run_compares_with_the_main_sha_its_previous_run_tested(
    repository: Repository,
) -> None:
    tested = repository.git("rev-parse", "HEAD").strip()
    for name in ("first.py", "second.py"):
        repository.git("switch", "--quiet", "--create", name)
        repository.write(name)
        repository.commit(name)
        repository.git("switch", "--quiet", "main")
        repository.git("merge", "--quiet", "--no-ff", "--no-edit", name)
    repository.git("switch", "--quiet", "--detach")

    assert changed_files(repository.root) == [Path("second.py")]
    repository.git("update-ref", "refs/worktree/changes-base", tested)
    assert sorted(changed_files(repository.root)) == [
        Path("first.py"),
        Path("second.py"),
    ]


def test_a_repository_without_main_fails_saying_what_git_said(
    repository: Repository,
) -> None:
    repository.git("branch", "--move", "trunk")

    with pytest.raises(ChangesError, match="merge-base HEAD main failed"):
        changed_files(repository.root)


def test_staged_files_are_only_those_in_the_index(repository: Repository) -> None:
    repository.write("staged.py")
    repository.git("add", "staged.py")
    repository.write("unstaged.py")

    assert staged_files(repository.root) == [Path("staged.py")]


def test_staged_files_of_a_merge_of_main_are_the_branchs_own_and_the_resolution(
    repository: Repository,
) -> None:
    repository.write("shared.py", "base\n")
    repository.commit("base")
    repository.git("switch", "--quiet", "--create", "task")
    repository.write("mine.py")
    repository.write("shared.py", "task\n")
    repository.commit("the task's own commit")
    repository.git("switch", "--quiet", "main")
    repository.write("someone_elses.py")
    repository.write("shared.py", "main\n")
    repository.commit("main moves on")
    repository.git("switch", "--quiet", "task")
    with pytest.raises(subprocess.CalledProcessError):
        repository.git("merge", "--quiet", "--no-edit", "main")
    repository.write("shared.py", "resolved\n")
    repository.git("add", "shared.py")

    assert sorted(staged_files(repository.root)) == [
        Path("mine.py"),
        Path("shared.py"),
    ]


def test_all_files_keeps_deleted_paths_and_narrows_to_the_paths_given(
    repository: Repository,
) -> None:
    repository.write(".gitignore", "ignored.py\n")
    repository.write("apps/one.py")
    repository.write("deleted.py")
    repository.commit("layout")
    repository.write("apps/new.py")
    repository.write("ignored.py")
    (repository.root / "deleted.py").unlink()

    assert sorted(all_files(repository.root)) == [
        Path(name)
        for name in (
            ".gitignore",
            "README.md",
            "apps/new.py",
            "apps/one.py",
            "deleted.py",
        )
    ]
    assert sorted(all_files(repository.root, (Path("apps"),))) == [
        Path("apps/new.py"),
        Path("apps/one.py"),
    ]


def test_manifest_is_checked_without_changes(repository: Repository) -> None:
    repository.write("stack.yml")
    repository.write("transform/dbt_project.yml")
    repository.commit("project")
    assert is_linted_dbt_sql(Path("transform/dbt_project.yml"))
    for discover in (changed_files, staged_files, all_files):
        assert Path("transform/dbt_project.yml") in discover(repository.root)
