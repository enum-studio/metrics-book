from collections.abc import Callable, Iterator

import pytest
from check_support import ContainerRunner, Scanner
from check_support import run_container as start_container
from check_support import scan as start_scan

from metrics_book.checks.runner import CheckResult
from metrics_book.checks.runner import run_checks as execute_checks


@pytest.fixture
def scan(docker_engine: None) -> Scanner:
    return start_scan


@pytest.fixture
def run_container(docker_engine: None) -> ContainerRunner:
    return start_container


@pytest.fixture
def run_checks(docker_engine: None) -> Callable[..., Iterator[CheckResult]]:
    return execute_checks
