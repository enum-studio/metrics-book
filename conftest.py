"""Check Docker ownership after suite and worker teardown has finished."""

import ast
import inspect
import json
import os
import shutil
import subprocess as subprocess_module
from collections.abc import Callable, Iterator
from functools import cache
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent
from types import ModuleType
from uuid import uuid4

import pytest
from docker_test_support import (
    GIT_CONFIG_PAIRS,
    GIT_REPOSITORY_ENV,
    WorkerNode,
    assert_no_run_resources,
    docker_deselected,
    remove_run_images,
    run_directory,
)
from docker_test_support import (
    docker_output as execute_docker,
)
from sync_adapter_test_support import register_sync_adapter

from metrics_book.dev.test_resources import cleanup_ownership_files, cleanup_resources

# Set by a run that leaves Docker out, so its child pytest runs do too.
DOCKER_DESELECTED = "MB_TEST_DOCKER_DESELECTED"

# mb check's TERM at a deadline or stop then still writes the suite's junit.
# The shared Postgres and Cerbos fixtures belong to this checkout's suites, which
# import testkit through pyproject's pythonpath. Nested runs copy this file into a
# folder outside the checkout, where neither exists.
# testkit.summary ends each run with its files and tests, as Vitest does, and
# testkit.name_guards fails a run that skips a guard of the reserved names.
pytest_plugins = ("metrics_book.checks.pytest_term",) + (
    ("testkit.fixtures", "testkit.summary", "testkit.name_guards")
    if (Path(__file__).parent / "stack/testkit/src/testkit").is_dir()
    else ()
)


@pytest.fixture
def registered_sync_adapter(monkeypatch: pytest.MonkeyPatch) -> None:
    register_sync_adapter(monkeypatch)


def pytest_runtest_logreport(report: pytest.TestReport | pytest.CollectReport) -> None:
    # The controller receives xdist reports too, before a deadline can kill it.
    if report.failed:
        location = (
            report.location
            if isinstance(report, pytest.TestReport)
            else (report.nodeid, None, "")
        )
        print(
            "\n"
            + json.dumps(
                dict(
                    file=location[0],
                    line=location[1] + 1 if location[1] is not None else 0,
                    what=report.nodeid
                    if isinstance(report, pytest.TestReport)
                    else str(report.longrepr),
                    code="test_failed",
                    traceback=str(report.longrepr),
                    rule="Tests must pass",
                    suggestion="Fix the failing test",
                )
            ),
            flush=True,
        )


pytest_collectreport = pytest_runtest_logreport


@pytest.hookimpl(tryfirst=True)
def pytest_configure(config: pytest.Config) -> None:
    # Hooks and collection must not inherit a caller's repository or config file.
    for name in GIT_REPOSITORY_ENV:
        os.environ.pop(name, None)
    # Numbered config pairs outlive their count and would fill a later test's gap.
    for name in [k for k in os.environ if k.startswith(GIT_CONFIG_PAIRS)]:
        os.environ.pop(name)
    os.environ["MB_TEST_DOCKER_RUN_ID"] = getattr(config, "workerinput", {}).get(
        "docker_run_id", uuid4().hex
    )
    os.environ["MB_TEST_DOCKER_CHECKOUT"] = str(Path(__file__).resolve().parent)
    os.environ["MB_TEST_DOCKER_OWNER"] = (
        config.workerinput["docker_owner"]
        if hasattr(config, "workerinput")
        else str(os.getpid())
    )
    if not config.option.pyargs:
        base = config.invocation_params.dir
        config.args.sort(key=lambda argument: collection_order(base, argument))


@pytest.hookimpl(tryfirst=True)
def pytest_sessionstart(session: pytest.Session) -> None:
    # Configure hooks have now registered every marker used by the expression.
    config = session.config
    if (
        os.environ.get(DOCKER_DESELECTED) == "1"
        and not config.option.collectonly
        and not docker_deselected(config)
    ):
        # A child run of a run without Docker stays out of Docker too. A child
        # collection lists every test, whatever its parent selected.
        expression = config.option.markexpr
        config.option.markexpr = (
            f"({expression}) and not docker" if expression else "not docker"
        )
    if docker_deselected(config):
        os.environ.pop("MB_CHECK_DOCKER_RUN_ID", None)
        socket_directory = TemporaryDirectory(prefix="mb-no-docker-")
        config.add_cleanup(socket_directory.cleanup)
        os.environ["DOCKER_HOST"] = (
            f"unix://{socket_directory.name}/docker-disabled.sock"
        )
        # DOCKER_HOST overrides DOCKER_CONTEXT; clear the context for child tools too.
        os.environ.pop("DOCKER_CONTEXT", None)
        os.environ[DOCKER_DESELECTED] = "1"
    if (
        not hasattr(config, "workerinput")
        and not config.option.collectonly
        and not docker_deselected(config)
    ):
        cleanup_resources(Path(__file__).resolve().parent)


def collection_order(base: Path, argument: str) -> tuple[tuple[int, str], ...]:
    """Order test paths so every path below a folder comes before a file in it.

    pytest 9 collects a folder again for a file given directly in it, and the
    subfolder nodes made then miss their conftest's fixtures, so a later path
    below that folder would fail with "fixture not found".
    """
    path = Path(os.path.abspath(base / argument.split("::", 1)[0]))
    if path.is_dir():
        return tuple((0, part) for part in path.parts)
    return (*((0, part) for part in path.parent.parts), (1, path.name))


@pytest.hookimpl(optionalhook=True)
def pytest_configure_node(node: WorkerNode) -> None:
    node.workerinput["docker_run_id"] = os.environ["MB_TEST_DOCKER_RUN_ID"]
    node.workerinput["docker_owner"] = os.environ["MB_TEST_DOCKER_OWNER"]


@pytest.hookimpl(wrapper=True, trylast=True)
def pytest_sessionfinish(session: pytest.Session) -> Iterator[None]:
    """Wrap every other session finish hook, so a conftest's failure cannot skip
    the run's Docker cleanup; it runs after them, as before."""
    try:
        yield
    finally:
        finish_docker_run(session)


def finish_docker_run(session: pytest.Session) -> None:
    if hasattr(session.config, "workerinput"):
        cleanup_ownership_files()
        return
    if session.config.option.collectonly or docker_deselected(session.config):
        return
    try:
        if shutil.which("docker") is not None:
            assert_no_run_resources(
                os.environ["MB_TEST_DOCKER_RUN_ID"], run_directory()
            )
        if run_directory().exists():
            shutil.rmtree(run_directory())
    except AssertionError as error:
        session.exitstatus = pytest.ExitCode.TESTS_FAILED
        reporter = session.config.pluginmanager.get_plugin("terminalreporter")
        if reporter is not None:
            reporter.write_line(str(error), red=True)
    finally:
        cleanup_resources(
            Path(__file__).resolve().parent, os.environ["MB_TEST_DOCKER_RUN_ID"]
        )
        # After the containers that could still hold them are gone.
        if shutil.which("docker") is not None:
            remove_run_images(os.environ["MB_TEST_DOCKER_RUN_ID"])


@pytest.fixture(scope="session")
def docker_engine() -> None:
    """Declare a dependency on a real Docker engine without starting it."""


@pytest.fixture(name="subprocess")
def docker_process(docker_engine: None) -> ModuleType:
    """Supply real process helpers for tests that invoke the Docker CLI directly."""
    return subprocess_module


@pytest.fixture
def docker_output(docker_engine: None) -> Callable[..., str]:
    return execute_docker


@cache
def dynamic_fixture_parameters(
    function: Callable[..., object],
) -> tuple[set[str], set[str]]:
    parameters, literals = set(), set()
    for call in ast.walk(ast.parse(dedent(inspect.getsource(function)))):
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == "getfixturevalue"
            and call.args
        ):
            argument = call.args[0]
            if isinstance(argument, ast.Name):
                parameters.add(argument.id)
            elif isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                literals.add(argument.value)
    return parameters, literals


def dynamic_fixture_names(
    item: pytest.Function, function: Callable[..., object]
) -> set[str]:
    parameters, names = dynamic_fixture_parameters(function)
    if hasattr(item, "callspec"):
        names = names | {
            value
            for name, value in item.callspec.params.items()
            if name in parameters and isinstance(value, str)
        }
    return names


def fixture_needs_docker(item: pytest.Function, name: str, seen: set[str]) -> bool:
    if name == "docker_engine":
        return True
    if name in seen:
        return False
    seen.add(name)
    # pytest has no public collection-time API for resolving fixture definitions.
    # The item's own closure comes first: a directly parametrized argument
    # replaces any fixture of the same name and needs no Docker.
    definitions = item._fixtureinfo.name2fixturedefs.get(
        name
    ) or item.session._fixturemanager.getfixturedefs(name, item)
    if not definitions:
        return False
    definition = definitions[-1]
    return any(
        fixture_needs_docker(item, argument, seen)
        for argument in (
            *definition.argnames,
            *dynamic_fixture_names(item, definition.func),
        )
    )


@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    for item in items:
        if not isinstance(item, pytest.Function):
            continue

        names = set(item.fixturenames) | dynamic_fixture_names(item, item.obj)
        if any(fixture_needs_docker(item, name, set()) for name in names):
            item.add_marker(pytest.mark.docker)
