"""Shared by the two tests a maintainer pays for and the free ones beside them."""

import os
import sys
from collections.abc import Generator

import pytest
from e2e_redact import private_values, redacted
from preflight import CORE_ROOT, STATE

# The helpers of the runner's tests and of the end-to-end tests, without the fixtures
# their own conftest files register.
for folder in ("stack/e2e", "stack/runner/tests", "stack/runner/tests/warehouses"):
    sys.path.insert(0, str(CORE_ROOT / folder))


def pytest_configure(config: pytest.Config) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    # A folder for each worker of pytest -n: a session clears its own as it starts.
    worker = os.environ.get("PYTEST_XDIST_WORKER", "")
    config.option.basetemp = str(STATE / f"pytest{worker}")


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_makereport(
    item: pytest.Item, call: pytest.CallInfo[None]
) -> Generator[None, pytest.TestReport, pytest.TestReport]:
    """Before anything prints a failure or what a test printed: neither the key, the
    project nor the account stands in it."""
    report = yield
    values = private_values(os.environ)
    if report.longrepr is not None:
        report.longrepr = redacted(str(report.longrepr), values)
    report.sections = [(name, redacted(text, values)) for name, text in report.sections]
    return report
