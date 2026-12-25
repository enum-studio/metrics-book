from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager

import pytest

from metrics_book.anfra_check.__main__ import main as check_main
from metrics_book.anfra_check.check import Finding
from metrics_book.anfra_check.check import check_root as inspect_anfra
from metrics_book.anfra_check.container import serving as start_serving


@pytest.fixture
def check_root(docker_engine: None) -> Callable[..., list[Finding]]:
    return inspect_anfra


@pytest.fixture
def main(docker_engine: None) -> Callable[[Sequence[str] | None], int]:
    return check_main


@pytest.fixture
def serving(docker_engine: None) -> Callable[..., AbstractContextManager[str]]:
    return start_serving
