"""The two tests that keep a project from declaring a core setting always run.

They hold every variable the api, the runner, an image or compose names to the
lists of names a project may not declare, so every light run and the release
checks name both. pytest exits 0 when a test is skipped, expected to fail or left
out by `-m`. This plugin of the root conftest.py fails the run when one of the two
is skipped or expected to fail, and runs one that the command names and an option
leaves out.
`reserved_name_guards_security_test.py` holds every list that names them equal.
"""

import os
from collections.abc import Generator
from pathlib import Path

import pytest

GUARDS = frozenset(
    {
        "apps/cli/tests/secrets/host_launch_security_test.py"
        "::test_every_compose_interpolation_is_reserved_for_projects",
        "apps/cli/tests/secrets/test_core_secrets.py"
        "::test_every_variable_a_core_container_reads_is_declared_or_not_a_secret",
    }
)


def guard_of(item: pytest.Item) -> str | None:
    # xdist adds an item's group to its id, after an @.
    found = item.nodeid.partition("@")[0]
    return found if found in GUARDS else None


def named_by(config: pytest.Config) -> set[str]:
    """The test ids the command names, however it writes their path."""
    found = set()
    for argument in config.args:
        path, _, test = argument.partition("::")
        absolute = Path(os.path.abspath(config.invocation_params.dir / path))
        if absolute.is_relative_to(config.rootpath):
            found.add(f"{absolute.relative_to(config.rootpath).as_posix()}::{test}")
    return found


# Outside every plugin that leaves tests out: -m, -k and --deselect. Put back, not
# refused: under xdist a refusal in a worker reaches the output without its reason.
@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_collection_modifyitems(
    config: pytest.Config, items: list[pytest.Item]
) -> Generator[None]:
    # A run that names only the file may still pick other tests with -k.
    asked = named_by(config)
    named = [item for item in items if guard_of(item) in asked]
    yield
    items += [item for item in named if item not in items]


# Outside pytest's own wrapper, which turns an expected failure into a skip.
@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_makereport(
    item: pytest.Item,
) -> Generator[None, pytest.TestReport, pytest.TestReport]:
    report = yield
    if report.skipped and (guard := guard_of(item)):
        report.outcome = "failed"
        report.longrepr = f"{guard} must run, and it was skipped"
        # A report that still carries this counts as an expected failure.
        vars(report).pop("wasxfail", None)
    return report
