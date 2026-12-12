"""The result cache: what is replayed, what is never, and how the store behaves."""

import json
import os
import time
from pathlib import Path

import pytest
from cli_support import FakeRunner, Repository
from result_cache_support import (
    SECURITY_SHARD,
    STAGE,
    green,
    invocation,
    passing_tests,
    plan,
    pytest_invocation,
    repository_with_inputs,
    run_green,
)
from typer.testing import CliRunner

from metrics_book.checks import result_cache
from metrics_book.checks.registry import Check, register
from metrics_book.checks.result_cache import Store, default_directory
from metrics_book.checks.runner import CheckResult, TestCounts
from metrics_book.cli import app
from metrics_book.commands import check as check_command
from metrics_book.output import codes


@pytest.fixture(autouse=True)
def quiet_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    """No `docker version` or `node --version` per test; one test changes them."""
    monkeypatch.setattr(result_cache, "_command", lambda *_a, **_k: "tool 1.0")


@pytest.fixture
def store(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("store") / "check-results"


@pytest.fixture
def repo(repository: Repository) -> Repository:
    return repository_with_inputs(repository)


def decision(repo: Repository, store: Path, planned: list, name: str = "check_a"):  # type: ignore[no-untyped-def,type-arg]
    return plan(repo.root, store, planned).decisions[name]


def test_a_check_that_passed_on_the_same_inputs_is_replayed(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    assert decision(repo, store, planned).status == "miss"
    run_green(repo.root, store, planned, "run-1")

    second = plan(repo.root, store, planned)
    hit = second.decisions["check_a"]
    assert (hit.status, hit.code) == ("hit", codes.CHECK_CACHE_HIT)
    assert hit.describe()["from_run"] == "run-1"
    assert hit.describe()["original_duration_ms"] == 1234
    remaining, replayed = second.split(planned)
    assert remaining == [] and [each.name for each in replayed] == ["check_a"]
    assert replayed[0].passed and replayed[0].duration_ms == 0


def test_a_replayed_test_suite_keeps_its_counts(repo: Repository, store: Path) -> None:
    planned = [pytest_invocation()]
    run_green(repo.root, store, planned)
    _, replayed = plan(repo.root, store, planned).split(planned)
    assert replayed[0].test_counts == passing_tests()


def depends_on(name: str, *after: str, **environment: str):  # type: ignore[no-untyped-def]
    each = invocation(name, **environment)
    return type(each)(**{**each.__dict__, "after": frozenset(after)})


def test_a_check_that_waited_for_a_replayed_one_no_longer_waits(
    repo: Repository, store: Path
) -> None:
    planned = [invocation("first"), depends_on("third", "first")]
    run_green(repo.root, store, planned)
    remaining, replayed = plan(repo.root, store, planned).split(planned)
    assert [each.name for each in replayed] == ["first", "third"]
    assert remaining == []


def test_a_producer_runs_when_a_check_that_waits_for_it_runs(
    repo: Repository, store: Path
) -> None:
    """`astro sync` writes ignored types that `tsc` reads; replaying it would
    leave them as they were, so `tsc` could pass without them and be stored."""
    green_run = [
        invocation("first"),
        invocation("second"),
        depends_on("third", "first"),
    ]
    run_green(repo.root, store, green_run)
    changed = [*green_run[:2], depends_on("third", "first", MB_FLAG="1")]
    cache = plan(repo.root, store, changed)
    remaining, replayed = cache.split(changed)
    assert [each.name for each in replayed] == ["second"]
    assert [each.name for each in remaining] == ["first", "third"]
    demoted = cache.decisions["first"]
    assert (demoted.status, demoted.reason) == (
        "miss",
        "a check that reads its output runs",
    )


def test_a_miss_names_the_inputs_that_changed_since_the_last_green_run(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    repo.write("apps/api/drizzle/0115_kit_preview_args.sql", "changed\n")
    miss = decision(repo, store, planned)
    assert miss.status == "miss"
    assert miss.reason == "an input changed since the last green run"
    assert miss.changed_inputs == ("files:apps/api",)


def test_process_environment_changes_the_key_but_session_noise_does_not(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    for noise in ("TERM_SESSION_ID", "CLAUDE_CODE_SESSION", "SSH_AUTH_SOCK"):
        monkeypatch.setenv(noise, "another")
        assert decision(repo, store, planned).status == "hit", noise
    monkeypatch.setenv("MB_ANY_SETTING", "1")
    miss = decision(repo, store, planned)
    assert (miss.status, miss.changed_inputs) == ("miss", ("environment",))


def test_a_different_path_is_a_different_run(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A test runs the binary PATH finds, such as the compose plugin."""
    planned = [invocation()]
    run_green(repo.root, store, planned)
    monkeypatch.setenv("PATH", f"{os.environ['PATH']}:/elsewhere")
    miss = decision(repo, store, planned)
    assert (miss.status, miss.changed_inputs) == ("miss", ("environment",))


@pytest.mark.parametrize(
    ("changed", "component"),
    [
        (invocation("check_a", "true", "--extra"), "check"),
        (invocation("check_a", "true", MB_FLAG="1"), "check"),
        (
            invocation("check_a").__class__(
                "check_a", "python", ("true",), deadline_seconds=60.0
            ),
            "check",
        ),
    ],
)
def test_the_checks_own_command_is_in_the_key(
    repo: Repository, store: Path, changed: object, component: str
) -> None:
    run_green(repo.root, store, [invocation()])
    miss = decision(repo, store, [changed])  # type: ignore[list-item]
    assert (miss.status, miss.changed_inputs) == ("miss", (component,))


def test_the_date_the_tools_the_images_and_the_commit_are_in_the_key(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tagged = [invocation("check_a", MB_TEST_API_IMAGE="api:abc")]
    monkeypatch.setattr(
        result_cache, "image_ids", lambda tags: dict.fromkeys(tags, "sha256:1")
    )
    run_green(repo.root, store, tagged)
    assert decision(repo, store, tagged).status == "hit"

    with monkeypatch.context() as other:
        other.setattr(result_cache, "today", lambda: "2099-01-01")
        assert decision(repo, store, tagged).changed_inputs == ("date",)
    with monkeypatch.context() as other:
        other.setattr(result_cache, "_command", lambda *_a, **_k: "tool 2.0")
        assert decision(repo, store, tagged).changed_inputs == ("tools",)
    with monkeypatch.context() as other:
        other.setattr(
            result_cache, "image_ids", lambda tags: dict.fromkeys(tags, "sha256:2")
        )
        assert decision(repo, store, tagged).changed_inputs == ("images",)
    repo.git("commit", "--quiet", "--allow-empty", "-m", "same tree, new commit")
    assert decision(repo, store, tagged).changed_inputs == ("history",)


def test_the_same_files_in_another_checkout_miss(
    repo: Repository, store: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    other = tmp_path_factory.mktemp("clone") / "again"
    repo.git("clone", "--quiet", str(repo.root), str(other))
    assert plan(other, store, planned).decisions["check_a"].changed_inputs == (
        "checkout",
    )


@pytest.mark.parametrize(
    "name",
    [
        STAGE,
        "ruff_check",
        "dbt_rules",
    ],
)
def test_these_checks_are_never_replayed(
    repo: Repository, store: Path, name: str
) -> None:
    planned = [invocation(name)]
    first = plan(
        repo.root,
        store,
        planned,
        evidence=frozenset({"dbt_rules"}),
    )
    first.finish(planned, [green(name)], "run-1", repo.root)
    second = plan(
        repo.root,
        store,
        planned,
        evidence=frozenset({"dbt_rules"}),
    )
    expected = name in {STAGE, "dbt_rules"}
    assert (second.decisions[name].status == "bypass") is expected
    assert second.stored == [] or not expected


def test_a_scanner_area_is_never_replayed(repo: Repository, store: Path) -> None:
    scanner = type(invocation())("trivy_fs", "scanners", ("trivy",))
    run_green(repo.root, store, [scanner])
    shown = plan(repo.root, store, [scanner]).decisions["trivy_fs"]
    assert (shown.status, shown.code) == ("bypass", codes.CHECK_CACHE_SCANNER)


def test_a_check_named_with_only_runs_and_refreshes_the_store(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned)
    asked = plan(repo.root, store, planned, requested=frozenset({"check_a"}))
    assert asked.decisions["check_a"].code == codes.CHECK_CACHE_REQUESTED
    assert asked.split(planned)[1] == []
    asked.finish(planned, [green("check_a")], "run-2", repo.root)
    assert asked.stored == ["check_a"]
    assert (
        plan(repo.root, store, planned).decisions["check_a"].describe()["from_run"]
        == "run-2"
    )


@pytest.mark.parametrize(
    ("result", "why"),
    [
        (green("check_a", exit_code=1), None),
        (CheckResult("check_a", "python", False, 5, "boom", 1), "did not pass"),
        (
            green(
                "check_a",
                findings=({"code": codes.CHECK_DEADLINE},),
            ),
            "check.deadline",
        ),
        (
            green("check_a", findings=({"code": "check.docker_cleanup"},)),
            "check.docker_cleanup",
        ),
        (green("check_a", partial_dataflow={"count": 2, "files": ["a"]}), "part of"),
    ],
)
def test_a_result_that_is_not_a_clean_pass_is_not_stored(
    repo: Repository, store: Path, result: CheckResult, why: str | None
) -> None:
    planned = [invocation()]
    first = plan(repo.root, store, planned)
    first.finish(planned, [result], "run-1", repo.root)
    assert first.stored == []
    assert plan(repo.root, store, planned).decisions["check_a"].status == "miss"
    if why is not None and result.passed:
        assert why in first.not_stored[0]["reason"]


@pytest.mark.parametrize(
    "counts",
    [
        None,
        TestCounts(5, 4, 0, 0, 1),
        TestCounts(5, 4, 1, 0, 0),
        TestCounts(5, 4, 0, 1, 0),
        TestCounts(0, 0, 0, 0, 0),
    ],
)
def test_a_test_suite_with_a_skipped_failed_or_uncounted_test_is_not_stored(
    repo: Repository, store: Path, counts: TestCounts | None
) -> None:
    planned = [pytest_invocation()]
    first = plan(repo.root, store, planned)
    result = green(SECURITY_SHARD, counts=counts)
    first.finish(planned, [result], "run-1", repo.root)
    assert first.stored == []
    assert plan(repo.root, store, planned).decisions[SECURITY_SHARD].status == "miss"


def test_inputs_that_change_during_a_run_store_nothing(
    repo: Repository, store: Path
) -> None:
    planned = [invocation()]
    first = plan(repo.root, store, planned)
    repo.write("stack/runner/src/metrics_book_runner/restore.py", "edited mid-run\n")
    first.finish(planned, [green("check_a")], "run-1", repo.root)
    assert first.stored == []
    assert "inputs changed during the run" in first.not_stored[0]["reason"]
    assert "files:stack/runner" in first.not_stored[0]["reason"]


@pytest.mark.parametrize(
    "damage",
    [
        lambda path, entry: path.write_text("{not json"),
        lambda path, entry: path.write_text(""),
        lambda path, entry: path.write_bytes(path.read_bytes()[:40]),
        lambda path, entry: path.write_text(json.dumps({**entry, "version": 99})),
        lambda path, entry: path.write_text(json.dumps({**entry, "key": "other"})),
        lambda path, entry: path.write_text(json.dumps({**entry, "result": None})),
        lambda path, entry: path.write_text(
            json.dumps({**entry, "result": {**entry["result"], "passed": False}})
        ),
        lambda path, entry: path.write_text(json.dumps([entry])),
        lambda path, entry: (path.unlink(), path.mkdir()),
    ],
)
def test_a_corrupt_entry_is_a_miss(repo: Repository, store: Path, damage) -> None:  # type: ignore[no-untyped-def]
    planned = [invocation()]
    run_green(repo.root, store, planned)
    (path,) = (store / "entries").glob("*.json")
    damage(path, json.loads(path.read_text()))
    assert decision(repo, store, planned).status == "miss"


def test_an_entry_is_written_whole_or_not_at_all(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    planned = [invocation()]
    run_green(repo.root, store, planned, "run-1")
    before = {each: each.read_bytes() for each in store.rglob("*.json")}

    def refuse(*_a: object, **_k: object) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", refuse)
    again = plan(repo.root, store, [invocation("check_b")])
    again.finish([invocation("check_b")], [green("check_b")], "run-2", repo.root)
    assert again.stored == []
    assert "disk full" in again.not_stored[0]["reason"]
    monkeypatch.undo()
    assert {each: each.read_bytes() for each in store.rglob("*.json")} == before
    assert not list(store.rglob("*.tmp"))


def test_the_store_holds_no_value_of_the_environment(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Built in code, so no literal in the file reads as a key (gitleaks).
    secret = "-".join(("planted", "infisical", "token", "not", "a", "secret"))
    monkeypatch.setenv("INFISICAL_TOKEN", secret)
    planned = [invocation("check_a", MB_API_KEY=secret)]
    run_green(repo.root, store, planned)
    held = b"".join(each.read_bytes() for each in store.rglob("*") if each.is_file())
    assert held and secret.encode() not in held
    import hashlib

    assert hashlib.sha256(secret.encode()).hexdigest().encode() not in held


def test_the_store_lives_outside_the_checkout_and_each_run_prunes_it(
    repo: Repository, store: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv(result_cache.ENVIRONMENT_VARIABLE, raising=False)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "xdg"))
    assert default_directory() == tmp_path / "xdg/metrics-book/check-results"
    monkeypatch.setenv(result_cache.ENVIRONMENT_VARIABLE, str(store))
    assert default_directory() == store
    planned = [invocation()]
    run_green(repo.root, store, planned)
    (entry,) = (store / "entries").glob("*.json")
    old = time.time() - result_cache.RETENTION_SECONDS - 60
    os.utime(entry, (old, old))
    leftover = store / "entries" / ".abandoned.tmp"
    leftover.write_text("x")
    os.utime(leftover, (old, old))
    Store(store).open().prune()
    assert not entry.exists() and not leftover.exists()


def test_a_store_that_cannot_open_turns_the_cache_off_and_fails_nothing(
    repo: Repository, tmp_path: Path
) -> None:
    blocked = tmp_path / "blocked"
    blocked.write_text("a file where the folder belongs")
    planned = [invocation()]
    shown = plan(repo.root, blocked, planned)
    assert shown.decisions["check_a"].code == codes.CHECK_CACHE_UNAVAILABLE
    assert shown.summary()["enabled"] is False
    assert shown.split(planned) == (planned, [])
    assert shown.finish(planned, [green("check_a")], "run-1", repo.root)[0].cache


def test_every_run_shares_one_salt(store: Path) -> None:
    first, second = Store(store).open(), Store(store).open()
    assert first.salt == second.salt and len(first.salt) == 32
    assert (store / "salt").stat().st_mode & 0o777 == 0o600


# The command, end to end with a fake runner.


@pytest.fixture
def command(
    repository: Repository,
    isolated_registry: None,
    fake_runner: FakeRunner,
    store: Path,
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
):  # type: ignore[no-untyped-def]
    monkeypatch.setattr(check_command, "runner", fake_runner)
    monkeypatch.setenv("MB_CHECK_CACHE_DIR", str(store))
    monkeypatch.setenv("MB_CHECK_STATE_DIR", str(tmp_path_factory.mktemp("state")))
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    register(Check("known", "test", ("true",), lambda _: True, required=True))

    def invoke(*arguments: str) -> dict[str, object]:
        result = CliRunner().invoke(app, ["check", "--all", "--json", *arguments])
        return json.loads(result.stdout)

    return invoke


def test_a_full_run_replays_what_the_last_one_proved(
    command,
    fake_runner: FakeRunner,
    repository: Repository,  # type: ignore[no-untyped-def]
) -> None:
    first = command()
    assert first["result_cache"]["stored"] == ["known"]  # type: ignore[index]
    assert first["checks"][0]["cache"]["status"] == "miss"  # type: ignore[index]
    assert len(fake_runner.calls) == 1

    second = command()
    assert len(fake_runner.calls) == 1
    entry = second["checks"][0]  # type: ignore[index]
    assert entry["passed"] and entry["cache"]["status"] == "hit"
    assert entry["cache"]["from_run"] and entry["cache"]["key"]
    assert second["result_cache"]["hits"] == 1  # type: ignore[index]

    repository.write("README.md", "edited\n")
    third = command()
    assert len(fake_runner.calls) == 2
    assert third["checks"][0]["cache"]["status"] == "miss"  # type: ignore[index]


def test_a_dry_run_says_what_would_come_from_the_cache_and_why(
    command,
    fake_runner: FakeRunner,  # type: ignore[no-untyped-def]
) -> None:
    command()
    shown = command("--dry-run")
    assert shown["planned"][0]["cache"]["status"] == "hit"  # type: ignore[index]
    assert shown["result_cache"]["hits"] == 1  # type: ignore[index]
    assert len(fake_runner.calls) == 1


def test_no_cache_and_a_release_run_everything_and_keep_nothing(
    command,
    fake_runner: FakeRunner,
    store: Path,
    monkeypatch: pytest.MonkeyPatch,  # type: ignore[no-untyped-def]
) -> None:
    refused = command("--no-cache")
    assert refused["checks"][0]["cache"]["code"] == codes.CHECK_CACHE_OFF  # type: ignore[index]
    assert not store.exists()
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    released = command()
    assert released["checks"][0]["cache"]["code"] == codes.CHECK_CACHE_RELEASE  # type: ignore[index]
    assert not store.exists() and len(fake_runner.calls) == 2


def test_a_failed_check_is_never_replayed(
    command,
    fake_runner: FakeRunner,  # type: ignore[no-untyped-def]
) -> None:
    fake_runner.failing = {"true"}
    assert not command()["passed"]
    fake_runner.failing = set()
    again = command()
    assert again["checks"][0]["cache"]["status"] == "miss"  # type: ignore[index]
    assert len(fake_runner.calls) == 2 and again["passed"]


def test_a_dry_run_creates_and_prunes_nothing(
    command,
    store: Path,  # type: ignore[no-untyped-def]
) -> None:
    shown = command("--dry-run")
    assert shown["planned"][0]["cache"]["status"] == "miss"  # type: ignore[index]
    assert not store.exists()
    command()
    old = store / "entries" / "old.json"
    old.write_text("{}")
    long_ago = time.time() - 30 * 24 * 3600
    os.utime(old, (long_ago, long_ago))
    command("--dry-run")
    assert old.exists()


def test_a_stopped_run_keeps_what_had_already_passed(
    command,
    fake_runner: FakeRunner,
    store: Path,
    monkeypatch: pytest.MonkeyPatch,  # type: ignore[no-untyped-def]
) -> None:
    """Ctrl-C, SIGTERM and SIGHUP reach the run as an interrupt."""
    register(Check("slow", "test", ("sleep",), lambda _: True, required=True))

    def stop_on_the_slow_one(command_line, cwd):  # type: ignore[no-untyped-def]
        if command_line[0] == "sleep":
            raise KeyboardInterrupt
        return fake_runner(command_line, cwd)

    monkeypatch.setattr(check_command, "runner", stop_on_the_slow_one)
    CliRunner().invoke(app, ["check", "--all", "--json", "--jobs", "1"])
    assert len(list((store / "entries").glob("*.json"))) == 1

    monkeypatch.setattr(check_command, "runner", fake_runner)
    again = command()
    status = {each["name"]: each["cache"]["status"] for each in again["checks"]}  # type: ignore[index]
    assert status == {"known": "hit", "slow": "miss"}
