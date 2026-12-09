"""A check started from a Git hook never writes into the commit being made."""

import shutil
from pathlib import Path

import pytest
from cli_support import Repository

from metrics_book.checks.runner import subprocess_runner


@pytest.mark.parametrize("hook", ["index", "repository"])
def test_a_check_started_from_a_commit_hook_leaves_the_hooks_index_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hook: str
) -> None:
    for name in ("outer", "package", "work"):
        (tmp_path / name).mkdir()
    outer = Repository(tmp_path / "outer")
    outer.write("committed.txt")
    outer.commit()
    package = Repository(tmp_path / "package")
    package.write("macros/package_macro.sql")
    package.commit()
    # git commit hands its hook the index it is building, a copy here.
    index = tmp_path / "hook-index"
    shutil.copyfile(outer.root / ".git/index", index)
    before = index.read_bytes()
    monkeypatch.setenv("GIT_INDEX_FILE", str(index))
    if hook == "repository":
        monkeypatch.setenv("GIT_DIR", str(outer.root / ".git"))
        monkeypatch.setenv("GIT_WORK_TREE", str(outer.root))

    # dbt deps installs a git package with a clone, as this check does.
    work = tmp_path / "work"
    outcome = subprocess_runner(
        ["git", "clone", "--quiet", str(package.root), "dbt_packages/package"], work
    )

    assert outcome.exit_code == 0, outcome.output + outcome.stderr
    assert index.read_bytes() == before
    assert (work / "dbt_packages/package/macros/package_macro.sql").is_file()
    assert (work / "dbt_packages/package/.git/index").is_file()


def test_a_check_starts_without_git_on_path_and_still_drops_the_hooks_variables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book import dbt_packages
    from metrics_book.checks.runner import child_environment
    from metrics_book.output.refusal import RefusalError

    python = Path(shutil.which("python3") or "")
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin/python3").symlink_to(python)
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    monkeypatch.setenv("GIT_INDEX_FILE", str(tmp_path / "hook-index"))
    monkeypatch.setenv("GIT_DIR", str(tmp_path / ".git"))
    dbt_packages._git_repository_environment.cache_clear()
    try:
        # A formatter needs no Git; a Git command of mb's own still refuses.
        environment = child_environment()
        with pytest.raises(RefusalError):
            dbt_packages.package_git_environment()
    finally:
        dbt_packages._git_repository_environment.cache_clear()

    assert "GIT_INDEX_FILE" not in environment
    assert "GIT_DIR" not in environment
    assert environment["PATH"] == str(tmp_path / "bin")
    outcome = subprocess_runner(["python3", "-c", "print('formatted')"], tmp_path)
    assert outcome.exit_code == 0, outcome.output + outcome.stderr
    assert "formatted" in outcome.output
