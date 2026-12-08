"""The result cache never replays a result whose inputs changed.

A replay skips a test, so a key that misses one input loosens it (AGENTS.md,
rule 13). Each test here breaks one input and expects a miss.
"""

import json
import os
import stat
import subprocess
import time
from pathlib import Path

import pytest
from cli_support import Repository
from result_cache_support import (
    INPUTS,
    SECURITY_SHARD,
    green,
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
    """The tool versions are one component; one test reads the real ones."""
    monkeypatch.setattr(result_cache, "_command", lambda *_a, **_k: "tool 1.0")
    monkeypatch.setattr(result_cache, "tools_component", lambda *_a, **_k: "tools")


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


def edit_entries(store: Path, change) -> int:  # type: ignore[no-untyped-def]
    """Hand-edit every stored entry, as a process with the user's rights could."""
    edited = 0
    for path in [
        *(store / "entries").glob("*.json"),
        *(store / "names").glob("*.json"),
    ]:
        entry = json.loads(path.read_text())
        change(entry["result"])
        path.write_text(json.dumps(entry))
        edited += 1
    return edited


@pytest.mark.parametrize(
    "tamper",
    [
        lambda r: r["test_counts"].update(skipped=3),
        lambda r: r["test_counts"].update(failed=1),
        lambda r: r["test_counts"].update(errors=1),
        lambda r: r["test_counts"].update(total=0, passed=0),
        lambda r: r["test_counts"].update(extra=1),
        lambda r: r["test_counts"].pop("skipped"),
        lambda r: r["test_counts"].update(total="5"),
        lambda r: r.update(test_counts=None),
        lambda r: r.pop("test_counts"),
        lambda r: r.update(passed=False),
    ],
    ids=[
        "skipped",
        "failed",
        "errors",
        "no tests",
        "extra field",
        "missing field",
        "text count",
        "no counts",
        "counts removed",
        "not passed",
    ],
)
def test_a_hand_edited_entry_is_a_miss_and_never_crashes_the_run(
    repo: Repository,
    store: Path,
    tamper,  # type: ignore[no-untyped-def]
) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    assert edit_entries(store, tamper) == 2
    cache = plan(repo.root, store, planned)
    assert cache.decisions[SECURITY_SHARD].status == "miss"
    remaining, replayed = cache.split(planned)
    assert replayed == [] and [each.name for each in remaining] == [SECURITY_SHARD]


def test_a_store_another_user_can_write_to_is_not_trusted(
    repo: Repository, store: Path
) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    (store / "entries").chmod(0o777)
    cache = plan(repo.root, store, planned)
    assert cache.unavailable is not None and "another user" in cache.unavailable
    assert {each.status for each in cache.decisions.values()} == {"bypass"}


def test_a_store_folder_that_is_a_link_is_not_trusted_or_pruned(
    repo: Repository, store: Path, tmp_path: Path
) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    victim = tmp_path / "victim"
    victim.mkdir(mode=0o700)
    kept = victim / "old.txt"
    kept.write_text("kept")
    long_ago = time.time() - 30 * 24 * 3600
    os.utime(kept, (long_ago, long_ago))
    for child in (store / "names").iterdir():
        child.unlink()
    (store / "names").rmdir()
    (store / "names").symlink_to(victim)
    cache = plan(repo.root, store, planned)
    assert cache.unavailable is not None and "link" in cache.unavailable
    assert kept.exists()


def test_a_repository_inside_the_checkout_turns_the_cache_off(
    repo: Repository, store: Path
) -> None:
    nested = repo.root / "vendored"
    nested.mkdir()
    subprocess.run(["git", "init", "--quiet"], cwd=nested, check=True)
    (nested / "a_security_test.py").write_text("x\n")
    subprocess.run(["git", "add", "."], cwd=nested, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "commit",
            "--quiet",
            "-m",
            "x",
        ],
        cwd=nested,
        check=True,
    )
    cache = plan(repo.root, store, [pytest_invocation()])
    assert cache.unavailable is not None and "vendored/" in cache.unavailable
    assert {each.status for each in cache.decisions.values()} == {"bypass"}


def test_a_gitignore_git_does_not_track_cannot_hide_a_test_from_the_key(
    repo: Repository, store: Path
) -> None:
    hidden = repo.root / "stack/runner/tests/warehouses"
    hidden.mkdir(parents=True, exist_ok=True)
    (hidden / ".gitignore").write_text("*\n")
    (hidden / "late_security_test.py").write_text("def test_it(): ...\n")
    cache = plan(repo.root, store, [pytest_invocation()])
    assert cache.unavailable is not None and "hidden" in cache.unavailable


def test_an_ignored_output_named_by_a_tracked_gitignore_is_no_input(
    repo: Repository, store: Path
) -> None:
    repo.write(".gitignore", "build/\n")
    repo.commit("ignore build")
    (repo.root / "build").mkdir()
    (repo.root / "build" / "out.js").write_text("x\n")
    assert plan(repo.root, store, [pytest_invocation()]).unavailable is None


def test_the_private_terms_list_outside_the_checkout_is_in_the_key(
    repo: Repository, store: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    terms = tmp_path.parent / f"{tmp_path.name}-terms.txt"
    terms.write_text("one\n")
    monkeypatch.setenv("MB_PRIVATE_TERMS_FILE", str(terms))
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    assert plan(repo.root, store, planned).decisions[SECURITY_SHARD].status == "hit"
    terms.write_text("one\ntwo\n")
    miss = plan(repo.root, store, planned).decisions[SECURITY_SHARD]
    assert (miss.status, miss.changed_inputs) == ("miss", ("external",))


def test_the_content_behind_a_link_that_leaves_the_checkout_is_in_the_key(
    repo: Repository, tmp_path: Path
) -> None:
    outside = tmp_path / "outside.txt"
    outside.write_text("one\n")
    os.symlink(outside, repo.root / "outside_link")
    salt = b"s" * 32
    before = tree_components(repo.root, salt)
    outside.write_text("two\n")
    assert tree_components(repo.root, salt) != before


def test_a_file_edited_and_put_back_during_the_run_is_not_stored(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    cache = plan(repo.root, store, planned)
    target = repo.root / "README.md"
    original = target.read_bytes()
    target.write_text("another content\n")
    target.write_bytes(original)
    later = time.time_ns() + 5_000_000_000
    os.utime(target, ns=(later, later))
    cache.finish(planned, [green("check_a")], "run-1", repo.root)
    assert cache.stored == []
    assert cache.not_stored[0]["reason"].startswith("inputs changed during the run")
    assert plan(repo.root, store, planned).decisions["check_a"].status == "miss"


def test_a_name_that_is_not_utf8_is_kept_byte_for_byte() -> None:
    names = result_cache._lines(b"plain\0caf\xe9\0")
    assert len(names) == 2 and names[0] == "plain"
    assert names[1].encode("utf-8", "surrogateescape") == b"caf\xe9"


def test_the_installed_tools_are_in_the_key(
    repo: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.undo()
    monkeypatch.setattr(result_cache, "_command", lambda *_a, **_k: "tool 1.0")
    first = result_cache.tools_component(repo.root, b"s" * 32)
    monkeypatch.setattr(result_cache, "_command", lambda *_a, **_k: "tool 2.0")
    assert result_cache.tools_component(repo.root, b"s" * 32) != first


def test_a_link_to_a_folder_turns_the_cache_off(
    repo: Repository, store: Path, tmp_path: Path
) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}-outside"
    outside.mkdir()
    (outside / "test_late.py").write_text("x\n")
    os.symlink(outside, repo.root / "linked")
    cache = plan(repo.root, store, [pytest_invocation()])
    assert cache.unavailable is not None and "link to a folder" in cache.unavailable


def test_a_store_under_a_folder_anyone_can_write_is_not_trusted(
    repo: Repository, tmp_path: Path
) -> None:
    open_folder = tmp_path / "open"
    open_folder.mkdir()
    open_folder.chmod(0o777)
    cache = plan(repo.root, open_folder / "store", [pytest_invocation()])
    assert cache.unavailable is not None and "anyone" in cache.unavailable


@pytest.mark.parametrize(
    "tamper",
    [
        lambda r: r.update(workers="many"),
        lambda r: r.update(workers=0),
        lambda r: r.update(findings=["text"]),
    ],
    ids=["text workers", "zero workers", "text finding"],
)
def test_an_entry_with_odd_workers_or_findings_is_a_miss(
    repo: Repository,
    store: Path,
    tamper,  # type: ignore[no-untyped-def]
) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    edit_entries(store, tamper)
    cache = plan(repo.root, store, planned)
    assert cache.decisions[SECURITY_SHARD].status == "miss"
    assert cache.split(planned)[1] == []
