"""The result cache never replays a result whose inputs changed.

A replay skips a test, so a key that misses one input loosens it (AGENTS.md,
rule 13). Each test here breaks one input and expects a miss.
"""

import os
import stat
from pathlib import Path

import pytest
from cli_support import Repository
from result_cache_support import (
    INPUTS,
    SECURITY_SHARD,
    invocation,
    plan,
    pytest_invocation,
    repository_with_inputs,
    run_green,
)

from metrics_book.checks import result_cache
from metrics_book.checks.result_cache import key_of, run_components, tree_components


@pytest.fixture(autouse=True)
def quiet_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(result_cache, "_command", lambda *_a, **_k: "tool 1.0")


@pytest.fixture
def repo(repository: Repository) -> Repository:
    return repository_with_inputs(repository)


@pytest.fixture
def store(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("store") / "check-results"


def edit(repo: Repository, path: str) -> None:
    repo.write(path, "edited\n")


def delete(repo: Repository, path: str) -> None:
    (repo.root / path).unlink()


def make_executable(repo: Repository, path: str) -> None:
    target = repo.root / path
    target.chmod(target.stat().st_mode | stat.S_IXUSR)


def add_beside(repo: Repository, path: str) -> None:
    repo.write(str(Path(path).with_name("untracked_new_file.txt")), "new\n")


def replace_with_link(repo: Repository, path: str) -> None:
    (repo.root / path).unlink()
    os.symlink("README.md", repo.root / path)


MUTATIONS = (edit, delete, make_executable, add_beside, replace_with_link)


def group(path: str) -> str:
    parts = path.split("/")
    if len(parts) == 1:
        return "."
    return (
        "/".join(parts[:2])
        if parts[0] in {"apps", "stack", "packages", "docs"}
        else parts[0]
    )


@pytest.mark.parametrize("mutation", MUTATIONS, ids=lambda each: each.__name__)
@pytest.mark.parametrize("path", INPUTS)
def test_changing_any_single_input_file_changes_its_component(
    repo: Repository,
    mutation,
    path: str,  # type: ignore[no-untyped-def]
) -> None:
    salt = b"s" * 32
    before = tree_components(repo.root, salt)
    mutation(repo, path)
    after = tree_components(repo.root, salt)
    changed = {
        name for name in {*before, *after} if before.get(name) != after.get(name)
    }
    assert f"files:{group(path)}" in changed, (mutation.__name__, path, changed)


def test_the_key_depends_on_every_component(repo: Repository, store: Path) -> None:
    salt = b"s" * 32
    components = {**run_components(repo.root, salt), "check": "c", "images": "i"}
    key = key_of(salt, components)
    assert components.keys() >= {"index", "history", "environment", "tools", "date"}
    for name in components:
        assert key_of(salt, {**components, name: "other"}) != key, name
    assert key_of(salt, {k: v for k, v in components.items() if k != "date"}) != key


@pytest.mark.parametrize("mutation", MUTATIONS, ids=lambda each: each.__name__)
@pytest.mark.parametrize("path", INPUTS)
def test_a_shard_that_passed_misses_when_any_input_changes(
    repo: Repository,
    store: Path,
    mutation,
    path: str,  # type: ignore[no-untyped-def]
) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    assert plan(repo.root, store, planned).decisions[SECURITY_SHARD].status == "hit"
    mutation(repo, path)
    after = plan(repo.root, store, planned).decisions[SECURITY_SHARD]
    assert after.status == "miss", (mutation.__name__, path)
    assert f"files:{group(path)}" in after.changed_inputs


@pytest.mark.parametrize(
    "mutation", (edit, delete, add_beside), ids=lambda m: m.__name__
)
def test_a_security_test_shard_misses_when_any_file_under_it_changes(
    repo: Repository,
    store: Path,
    mutation,  # type: ignore[no-untyped-def]
) -> None:
    folder = "stack/runner/tests/warehouses"
    for name in ("a_security_test.py", "b_security_test.py", "support/helper.py"):
        repo.write(f"{folder}/{name}", f"{name}\n")
    repo.commit("shard files")
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    for name in ("a_security_test.py", "b_security_test.py", "support/helper.py"):
        repo.git("checkout", "--quiet", "--", folder)
        repo.git("clean", "--quiet", "--force", "--", folder)
        assert plan(repo.root, store, planned).decisions[SECURITY_SHARD].status == "hit"
        mutation(repo, f"{folder}/{name}")
        assert (
            plan(repo.root, store, planned).decisions[SECURITY_SHARD].status == "miss"
        )


def test_a_file_staged_but_not_committed_still_changes_the_key(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    repo.write("docs/decisions/new.md", "x\n")
    repo.git("add", "docs/decisions/new.md")
    assert plan(repo.root, store, planned).decisions["check_a"].status == "miss"


def test_an_ignored_file_is_not_an_input_but_a_tracked_one_always_is(
    repo: Repository, store: Path
) -> None:
    repo.write(".gitignore", "build/\n.metrics_book/state/\n")
    repo.commit("ignore")
    planned = [invocation()]
    run_green(repo.root, store, planned)
    repo.write("build/output.txt", "a build output\n")
    repo.write(".metrics_book/state/check/progress-1.jsonl", "{}\n")
    assert plan(repo.root, store, planned).decisions["check_a"].status == "hit"
    repo.write(".gitignore", "build/\n")
    assert plan(repo.root, store, planned).decisions["check_a"].status == "miss"


def test_the_progress_files_of_a_repository_that_does_not_ignore_them_are_no_input(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    repo.write(".metrics_book/state/check/progress-1.jsonl", "{}\n")
    assert plan(repo.root, store, planned).decisions["check_a"].status == "hit"
