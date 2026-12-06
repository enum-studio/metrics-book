"""Stacks grouped by the data state their modules need, side by side.

A group is one stack per warehouse that several modules share, and one xdist
group, so `pytest -n <workers> --dist loadgroup` runs every group at once, each
on its own worker. A group's modules run in the order of GROUPS. At its start
each module checks that the stack is in the state the previous module handed
on: the runs, nothing unfinished, the served run and the commit everything is
of. Tests whose subject is a stack's own lifecycle start their own stack.
"""

import fcntl
import os
import sys
import threading
import time
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx
import pytest
import testkit
from e2e_selection import (
    GROUP_SECONDS,
    OPERATIONS_GROUPS,
    OWN_CASE_MODULES,
    case_group,
    group_seconds,
    operations_group,
    reverse_etl_sync_group,
    warehouses,
)
from e2e_support import (
    CORE_ROOT,
    CORE_TAGS,
    GROUPS,
    OWN_GROUPS,
    OWN_MODULES,
    OWN_STACKS,
    STACKS,
    SUMMARY,
    E2eStack,
    GroupStacks,
    JobRun,
    claim_run,
    docker_builds,
    group_key,
    group_stack,
    mark_build,
    module_name,
    prebuild,
    prebuild_slot,
    prune_timings,
    remove_prebuilt,
    selected_groups,
    shared_chain,
    splits_cases,
    stack_groups,
    sweep_finished_runs,
    write_timing,
)
from e2e_support import pytest_ignore_collect as pytest_ignore_collect
from test_rotation_support import rotation_cases

from metrics_book.checks.runner import usable_cpus
from metrics_book.dev import DevError

sys.path.insert(0, str(CORE_ROOT / "apps/cli/tests"))
sys.path.insert(0, str(CORE_ROOT / "apps/cli/tests/templates"))

# The marker of a failed build keeps the end of its error, where mb build's
# output says why.
MARKER_ERROR_CHARS = 8000


@dataclass
class Builds:
    """The controller's group image builds, which run beside the workers."""

    pool: ThreadPoolExecutor
    stopped: threading.Event = field(default_factory=threading.Event)
    running: set[tuple[str, str]] = field(default_factory=set)
    lock: threading.Lock = field(default_factory=threading.Lock)


BUILDS = pytest.StashKey[Builds]()


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--e2e-group", help="Run only this end-to-end group bucket")


def build_seconds(key: tuple[str, str]) -> int:
    # bootstrap_failure runs as its own stack, under an xdist group with no
    # warehouse suffix.
    name = "_".join(key)
    return GROUP_SECONDS[name if name in GROUP_SECONDS else key[0]]


def prebuild_threads() -> int:
    """One group build per four usable CPUs.

    Builds run in the Docker daemon, outside the CPU mb check measures for e2e
    and so outside the share it grants, so the share does not size them.
    """
    return max(1, usable_cpus()[0] // 4)


def pytest_sessionstart(session: pytest.Session) -> None:
    """Build core images first, then group images beside the workers.

    Each selected group gets a pending marker before xdist starts a worker;
    a worker's stack waits for its own group's marker, not for every build.
    """
    config = session.config
    config.stash[CORE_TAGS] = []
    selected = selected_groups(config)
    if hasattr(config, "workerinput"):
        return
    if config.option.collectonly:
        return
    with (CORE_ROOT / ".metrics_book/state/e2e/sweep.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prune_timings()
    if not selected:
        return
    sweep_finished_runs()
    deadline = time.time() + float(os.environ.get("MB_CHECK_DEADLINE_SECONDS", "1800"))
    for group, warehouse in selected:
        mark_build(group, warehouse, state="pending", deadline=deadline)
    builds = Builds(ThreadPoolExecutor(1))
    config.stash[BUILDS] = builds

    def build(key: tuple[str, str]) -> str:
        """Build one group's images; the error text, empty when it passed."""
        with builds.lock:
            if builds.stopped.is_set():
                return ""
            builds.running.add(key)
        started = time.monotonic()
        # Anything that stops prebuild before it returns fails the group.
        error = "the image build stopped before it finished"
        try:
            with prebuild_slot(prebuild_threads()), docker_builds():
                prebuild(key[0], key[1], GROUPS[key[0]].prepare_copy())
            error = ""
        except Exception as failure:
            # The marker carries it to the group's worker, which fails with it.
            error = str(failure) or type(failure).__name__
            if isinstance(failure, DevError) and failure.output:
                error += "\n" + failure.output
            print(f"{key[1]} {key[0]} image build failed:\n{error}", file=sys.stderr)
        finally:
            mark_build(
                *key,
                state="failed" if error else "ready",
                error=error[-MARKER_ERROR_CHARS:],
            )
            with builds.lock:
                builds.running.discard(key)
            write_timing(
                {
                    "kind": "prebuild",
                    "group": key[0],
                    "warehouse": key[1],
                    "seconds": time.monotonic() - started,
                    "outcome": "failed" if error else "ready",
                }
            )
        return error

    def build_all() -> None:
        first = build(selected[0])
        remaining = sorted(selected[1:], key=lambda key: -build_seconds(key))
        if first:
            # The first build makes the core images every other group needs.
            # Under the lock, so a finishing session's remove_prebuilt never
            # sees a run folder these markers would make again.
            with builds.lock:
                if builds.stopped.is_set():
                    return
                for key in remaining:
                    mark_build(
                        *key,
                        state="failed",
                        error=f"the core images did not build:\n{first}"[
                            -MARKER_ERROR_CHARS:
                        ],
                    )
            return
        with ThreadPoolExecutor(prebuild_threads()) as groups:
            list(groups.map(build, remaining))

    builds.pool.submit(build_all)


def pytest_generate_tests(metafunc: pytest.Metafunc) -> None:
    if metafunc.function.__name__ == "test_warning_oracle":
        # Use the commit label; input changes never select the numeric full sweep.
        cases = rotation_cases(
            ["numeric"],
            1,
            [
                "stack/e2e/test_semantic_filters.py",
                "stack/e2e/warning_sweep.py",
                "stack/e2e/conftest.py",
                "stack/e2e/e2e_selection.py",
            ],
        )
        metafunc.parametrize(
            "rotation", [pytest.param(case.id, id=case.id) for case in cases]
        )
    for fixture in (
        "stack",
        "screens",
        "phase_7",
        "warehouse",
        "legacy_stack",
        "sync_stack",
    ):
        if fixture in metafunc.fixturenames:
            module, test = metafunc.module.__name__, metafunc.function.__name__
            choices = warehouses(module, test)
            params: list[Any] = list(choices)
            if fixture in {"phase_7", "sync_stack"}:
                params = [
                    pytest.param(
                        (
                            operations_group(test, warehouse)
                            if fixture == "phase_7"
                            else reverse_etl_sync_group(test, warehouse),
                            warehouse,
                        ),
                        id=warehouse,
                    )
                    for warehouse in choices
                ]
            elif fixture == "stack" and any(
                splits_cases(module, warehouse) for warehouse in choices
            ):
                # A module-scoped stack is shared by every case with the same
                # parameter, so where cases leave the group the group is in it.
                # A case cut by dataset runs once on each of its groups.
                params = [
                    pytest.param(
                        (group, warehouse),
                        id=warehouse if len(groups) == 1 else f"{warehouse}-{group}",
                    )
                    for warehouse in choices
                    for groups in [stack_groups(module, warehouse, test)]
                    for group in groups
                ]
            metafunc.parametrize(
                fixture,
                params,
                indirect=fixture != "warehouse",
                scope="module",
            )


E2E_DIR = Path(__file__).parent.resolve()


def only_end_to_end(config: pytest.Config) -> bool:
    start = config.invocation_params.dir
    paths = [(start / arg.split("::")[0]).resolve() for arg in config.args] or [start]
    return all(path == E2E_DIR or E2E_DIR in path.parents for path in paths)


def pytest_configure(config: pytest.Config) -> None:
    config.stash[SUMMARY] = []
    config.stash[STACKS] = GroupStacks()
    # loadgroup otherwise sorts by test count, putting one long proof last.
    config.option.loadscopereorder = False
    # Workers get <basetemp>/<worker> from xdist; only the controller sets it.
    if not hasattr(config, "workerinput"):
        bucket = config.getoption("e2e_group", default=None)
        if bucket and bucket not in GROUP_SECONDS:
            pytest.exit(f"--e2e-group {bucket!r} matched no cases", returncode=2)
        if bucket:
            os.environ["MB_E2E_CHECK_GROUP"] = bucket
            duration = float(os.environ.get("MB_CHECK_DEADLINE_SECONDS", "1800"))
            os.environ["MB_E2E_DEADLINE"] = str(time.monotonic() + duration)
        else:
            os.environ.pop("MB_E2E_DEADLINE", None)
        os.environ.setdefault("MB_E2E_RUN_ID", uuid.uuid4().hex)
        if not config.option.collectonly:
            claim_run()
        if only_end_to_end(config):
            # pytest creates basetemp itself but not its parent, and collection
            # alone needs neither. The folder is inside the core checkout, so
            # it is set only when nothing else runs in the process: a CLI test
            # whose tmp_path is inside the checkout finds the core from its
            # working folder.
            if not config.option.collectonly:
                (
                    CORE_ROOT
                    / ".metrics_book/state/e2e/pytest"
                    / os.environ["MB_E2E_RUN_ID"]
                ).mkdir(parents=True, exist_ok=True)
            config.option.basetemp = str(
                CORE_ROOT
                / ".metrics_book/state/e2e/pytest"
                / os.environ["MB_E2E_RUN_ID"]
                / str(config.getoption("e2e_group") or "all")
            )
    else:
        os.environ["MB_E2E_RUN_ID"] = config.workerinput["e2e_run_id"]
        if deadline := config.workerinput.get("e2e_deadline"):
            os.environ["MB_E2E_DEADLINE"] = deadline
        else:
            os.environ.pop("MB_E2E_DEADLINE", None)


@pytest.hookimpl(optionalhook=True)
def pytest_configure_node(node: Any) -> None:
    node.workerinput["e2e_run_id"] = os.environ["MB_E2E_RUN_ID"]
    if deadline := os.environ.get("MB_E2E_DEADLINE"):
        node.workerinput["e2e_deadline"] = deadline


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_collection_modifyitems(
    config: pytest.Config, items: list[pytest.Item]
) -> Iterator[None]:
    """Mark each test's xdist group before xdist reads it, and put each group's
    modules in their order once pytest has ordered the parameters."""
    for item in items:
        if Path(str(item.path)).parent == Path(__file__).parent:
            warehouses(module_name(item))
        key = group_key(item)
        if key is not None:
            item.add_marker(pytest.mark.xdist_group("_".join(key)))
        elif module_name(item) == "test_reverse_etl":
            assert isinstance(item, pytest.Function)
            if "legacy_stack" in item.fixturenames:
                group, warehouse = (
                    "reverse_etl_legacy",
                    item.callspec.params["legacy_stack"],
                )
            else:
                group, warehouse = item.callspec.params["sync_stack"]
            item.add_marker(pytest.mark.xdist_group(f"{group}_{warehouse}"))
        elif module_name(item) in OWN_MODULES:
            item.add_marker(pytest.mark.xdist_group(module_name(item)))
        elif module_name(item) in OWN_CASE_MODULES:
            item.add_marker(
                pytest.mark.xdist_group(case_group(module_name(item), item.name))
            )
        elif item.name.split("[")[0] in OWN_STACKS:
            group = OWN_GROUPS[item.name.split("[")[0]]
            warehouse = getattr(item, "callspec", None)
            if warehouse is not None and "warehouse" in warehouse.params:
                group += "_" + str(warehouse.params["warehouse"])
            item.add_marker(pytest.mark.xdist_group(group))
        else:
            item.add_marker(pytest.mark.xdist_group("no_stack"))
    bucket = config.getoption("e2e_group")
    if bucket:
        selected: list[pytest.Item] = []
        deselected: list[pytest.Item] = []
        for item in items:
            marker = item.get_closest_marker("xdist_group")
            assert marker is not None
            (
                selected if str(marker.args[0]).split("::")[0] == bucket else deselected
            ).append(item)
        if not selected:
            pytest.exit(f"--e2e-group {bucket!r} matched no cases", returncode=2)
        config.hook.pytest_deselected(items=deselected)
        items[:] = selected
    yield

    def order(item: pytest.Item) -> tuple[int, str, int, int]:
        marker = item.get_closest_marker("xdist_group")
        name = str(marker.args[0]) if marker is not None else "no_stack"
        key = group_key(item)
        source_order = 0
        if module_name(item) == "test_reverse_etl":
            line = item.location[1]
            assert line is not None
            source_order = line
        return (
            -group_seconds(name),
            name,
            GROUPS[key[0]].modules.index(module_name(item)) if key else 0,
            OPERATIONS_GROUPS[key[0]].index(item.name.split("[")[0])
            if key and key[0] in OPERATIONS_GROUPS
            else source_order,
        )

    items.sort(key=order)


def pytest_collection_finish(session: pytest.Session) -> None:
    stacks = session.config.stash[STACKS]
    last: dict[tuple[str, str], pytest.Item] = {}
    for item, following in zip(
        session.items,
        [*session.items[1:], *([None] if session.items else [])],
        strict=True,
    ):
        key = group_key(item)
        if key is None:
            continue
        last[key] = item
        if following is None or (group_key(following), module_name(following)) != (
            key,
            module_name(item),
        ):
            stacks.last_of_module.add(id(item))
    stacks.last_of_group = {id(item) for item in last.values()}


@pytest.hookimpl(wrapper=True)
def pytest_runtest_teardown(item: pytest.Item) -> Iterator[None]:
    """A module hands on its state after its last test; a group's stack goes
    after the group's last test, so a worker never holds two."""
    stacks = item.config.stash[STACKS]
    key = group_key(item)
    try:
        yield
        if key in stacks.open and id(item) in stacks.last_of_module:
            stacks.hand_on(key)
    finally:
        if key in stacks.open and id(item) in stacks.last_of_group:
            stacks.close(key)


def pytest_sessionfinish(
    session: pytest.Session, exitstatus: int | pytest.ExitCode
) -> None:
    config = session.config
    stacks = config.stash[STACKS]
    try:
        for key in list(stacks.open):
            stacks.close(key)
    finally:
        config.stash[SUMMARY].extend(stacks.timings)
        if hasattr(config, "workeroutput"):
            config.workeroutput["end_to_end"] = config.stash[SUMMARY]
        elif not config.option.collectonly:
            finish_builds(config, exitstatus)


def finish_builds(config: pytest.Config, exitstatus: int | pytest.ExitCode) -> None:
    """Stop the image builds, then remove this run's image tags.

    After a TERM the runner sends KILL 10 s later, and a running mb build can
    take minutes, so an interrupted session does not wait for one. Removing
    tags while a build still writes them would leave tags with no manifest, so
    those stay for the next session's sweep, which takes a dead owner's run.
    """
    builds = config.stash.get(BUILDS, None)
    if builds is not None:
        with builds.lock:
            builds.stopped.set()
        builds.pool.shutdown(
            wait=exitstatus != pytest.ExitCode.INTERRUPTED, cancel_futures=True
        )
        with builds.lock:
            running = sorted("_".join(key) for key in builds.running)
        if running:
            print(
                f"Kept this run's image tags: {', '.join(running)} still building; "
                "the next session's sweep removes them",
                file=sys.stderr,
            )
            return
    remove_prebuilt()


@pytest.hookimpl(optionalhook=True)
def pytest_testnodedown(node: Any, error: object) -> None:
    node.config.stash[SUMMARY].extend(node.workeroutput.get("end_to_end", []))


def pytest_terminal_summary(
    terminalreporter: pytest.TerminalReporter, config: pytest.Config
) -> None:
    """The wall time of each run and the totals reconciled, after the results."""
    if config.stash[SUMMARY]:
        terminalreporter.write_sep("-", "end to end")
        for line in config.stash[SUMMARY]:
            terminalreporter.write_line(line)


@pytest.fixture
def summary(request: pytest.FixtureRequest) -> list[str]:
    return request.config.stash[SUMMARY]


@pytest.fixture(scope="module")
def stack(request: pytest.FixtureRequest) -> E2eStack:
    return group_stack(request)


@pytest.fixture(scope="module")
def first_run(request: pytest.FixtureRequest, stack: E2eStack) -> JobRun:
    return shared_chain(request, stack)


@pytest.fixture(scope="module")
def connector(
    stack: E2eStack, first_run: JobRun
) -> Iterator[tuple[httpx.Client, httpx.Client, str]]:
    admin = stack.signed_in_client("dev@metrics-book.test")
    created = admin.post(
        "/api/v1/admin/service-accounts/e2e_connector/api-keys",
        json={"expires_in_days": 1},
    )
    assert created.status_code == 201
    key_id = created.json()["id"]
    with httpx.Client(
        base_url=stack.url,
        headers={"Authorization": "Bearer " + created.json()["key"]},
        timeout=600,
    ) as service:
        yield admin, service, key_id
    # A group's modules share one stack, and an account holds two live keys.
    revoked = admin.delete(
        f"/api/v1/admin/service-accounts/e2e_connector/api-keys/{key_id}"
    )
    assert revoked.status_code == 200, revoked.text


@pytest.fixture(scope="session")
def installed_wheel() -> Path:
    return testkit.wheel().mb
