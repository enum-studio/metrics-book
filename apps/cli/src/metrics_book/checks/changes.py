"""Which files a change touched, from Git, as paths relative to the repository root."""

import subprocess
from collections.abc import Callable
from functools import partial
from pathlib import Path

BASE_BRANCH = "main"
# The checkout's own main and the last one it fetched: either can be behind.
BASE_REFS = (f"refs/heads/{BASE_BRANCH}", f"refs/remotes/origin/{BASE_BRANCH}")


class ChangesError(Exception):
    pass


def repository_root(start: Path) -> Path:
    return Path(_git(start, "rev-parse", "--show-toplevel").strip())


def git_common_directory(root: Path) -> Path:
    """Where the history lives: `root/.git`, or the main checkout's for a worktree."""
    shown = _git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return Path(shown.strip())


NAMED_BASE = "refs/worktree/changes-base"


def unborn(git: Callable[..., str], failure: type[Exception] = ChangesError) -> bool:
    """Whether HEAD names a branch with no commit yet, by running `git`, which
    raises `failure` when a command fails. Any other trouble with HEAD, or with
    git itself, is left to the next git command, which fails on it."""
    try:
        branch = git("symbolic-ref", "--quiet", "HEAD").strip()
    except failure:
        return False  # a detached HEAD, which names a commit
    return branch not in git("for-each-ref", "--format=%(refname)", branch).split()


def change_base(git: Callable[..., str]) -> str:
    """The commit a change is measured from, by running `git` in the checkout.

    The checkout's own ref `refs/worktree/changes-base` names it outright: the
    merge gate points it at the last main SHA whose gate run passed, because
    one push can land several merges. Being per worktree, it never reaches the
    temporary repositories tests make. Otherwise, on a branch, main included,
    the base is the merge base with main or origin/main, whichever is closer to
    HEAD: worktrees are cut from origin/main while the local main they share
    stays behind, and measuring from that one counts what others merged since.
    Nothing is fetched. A detached HEAD that main or origin/main already holds
    is a run at a main SHA, so the base is where that commit landed from: the
    merge base of its parents. Git does not record which parent was main, and a
    phase that merged main before main fast-forwarded to it has main second, so
    both sides count. A squash merge's base is its one parent; a root commit's
    is the empty tree. So is a repository with no commit yet, such as a project
    `mb init` made without a Git identity to commit as: every file is new. A
    shallow checkout fails, since its missing history would select nothing.
    """
    if git("for-each-ref", "--format=%(refname)", NAMED_BASE).strip():
        return git("rev-parse", "--verify", f"{NAMED_BASE}^{{commit}}").strip()
    if unborn(git):
        return git("hash-object", "-t", "tree", "/dev/null").strip()
    on_main = (
        not git("branch", "--show-current").strip()
        and git(
            "for-each-ref",
            "--contains=HEAD",
            "--format=%(refname)",
            *BASE_REFS,
        ).strip()
    )
    if not on_main:
        known = git("for-each-ref", "--format=%(refname)", *BASE_REFS).split()
        # Given several commits, git answers the best ancestor HEAD shares with
        # any of them. With neither ref, it fails naming main.
        return git("merge-base", "HEAD", *(known or [BASE_BRANCH])).strip()
    parents = git("rev-list", "--parents", "--max-count=1", "HEAD").split()[1:]
    if parents:
        return git("merge-base", "--octopus", *parents).strip()
    if git("rev-parse", "--is-shallow-repository").strip() == "true":
        raise ChangesError(
            "HEAD's parents are missing from this shallow checkout; fetch the "
            f"history or point {NAMED_BASE} at the commit to compare with"
        )
    return git("hash-object", "-t", "tree", "/dev/null").strip()


def changed_files(root: Path) -> list[Path]:
    """Files that differ from the change base or are not yet tracked."""
    base = change_base(partial(_git, root))
    changed = _git(root, "diff", "--name-only", "--no-renames", "-z", base)
    untracked = _git(root, "ls-files", "--others", "--exclude-standard", "-z")
    return _paths(root, changed, untracked)


def changed_since_base(home: Path, folder: str) -> dict[str, str | None]:
    """Each file under `folder` of `home` that differs from the change base, by
    its path from `home`, with the text the base held there; None for a file
    the base did not hold."""
    base = change_base(partial(_git, home))
    within = ("--", folder)
    changed = _git(
        home, "diff", "--name-only", "--no-renames", "--relative", "-z", base, *within
    )
    untracked = _git(home, "ls-files", "--others", "--exclude-standard", "-z", *within)
    held = set(
        _git(home, "ls-tree", "-r", "--name-only", "-z", base, *within).split("\0")
    )
    return {
        name: _git(home, "show", f"{base}:./{name}") if name in held else None
        for name in (changed + untracked).split("\0")
        if name
    }


def staged_files(root: Path) -> list[Path]:
    """Files the commit being made changes: the index against HEAD.

    A merge in progress, such as main merged into a branch, is measured from
    MERGE_HEAD instead: the files where the staged tree differs from what is
    being merged in. That is the branch's own work plus any conflict
    resolution, the set plain `mb check` takes from the merge base with main.
    What main changed was checked on main.
    """
    merge_head = _git(root, "rev-parse", "--git-path", "MERGE_HEAD").strip()
    against = ["MERGE_HEAD"] if (root / merge_head).is_file() else []
    staged = _git(
        root, "diff", "--name-only", "--no-renames", "-z", "--cached", *against
    )
    return _paths(root, staged)


def ignored_build_paths(root: Path) -> list[str]:
    # Match gitleaks' ignored build folders, but let Git keep tracked source.
    folders = (
        ".claude/worktrees",
        "node_modules",
        ".venv",
        "target",
        "dbt_packages",
        "dist",
        ".metrics_book/state",
    )
    return [
        name
        for name in ignored_paths(root)
        if name and any(f"/{folder}/" in f"/{name}" for folder in folders)
    ]


def ignored_paths(root: Path) -> list[str]:
    return list(
        filter(
            None,
            _git(
                root,
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
                "-z",
            ).split("\0"),
        )
    )


def all_files(root: Path, within: tuple[Path, ...] = ()) -> list[Path]:
    """Every tracked or untracked-but-not-ignored file, or those under `within`."""
    listed = _git(
        root,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        *(path.as_posix() for path in within),
    )
    deleted = _git(
        root,
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=D",
        "--cached",
        "--",
        *(path.as_posix() for path in within),
    )
    return _paths(root, listed, deleted)


def _paths(root: Path, *listings: str) -> list[Path]:
    names = dict.fromkeys(
        name for listing in listings for name in listing.split("\0") if name
    )
    marker = Path("transform/dbt_project.yml")
    if (root / "stack.yml").is_file() and (root / marker).is_file():
        names[marker.as_posix()] = None
    # A file tracked in the index but removed from the working tree is still listed.
    return [
        Path(name)
        for name in names
        if not (root / name).is_dir() or (root / name).is_symlink()
    ]


def _git(cwd: Path, *arguments: str) -> str:
    completed = subprocess.run(
        ["git", *arguments],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="surrogateescape",
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if completed.returncode != 0:
        raise ChangesError(
            f"git {' '.join(arguments)} failed: {completed.stderr.strip()}"
        )
    return completed.stdout
