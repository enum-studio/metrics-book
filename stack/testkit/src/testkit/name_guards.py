"""The two tests that keep a project from declaring a core setting always run.

They hold every variable the api, the runner, an image or compose names to the
lists of names a project may not declare, so every light run and the release
checks name both. pytest exits 0 when a test is skipped, expected to fail or left
out by `-m`. For these two, this plugin of the root conftest.py fails the run.
`reserved_name_guards_security_test.py` holds every list that names them equal.
"""

from collections.abc import Generator, Sequence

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


def pytest_deselected(items: Sequence[pytest.Item]) -> None:
    for item in items:
        # A run that names only the file may still pick other tests with -k.
        if (guard := guard_of(item)) and guard in item.config.args:
            raise pytest.UsageError(f"{guard} was left out of a run that names it")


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
