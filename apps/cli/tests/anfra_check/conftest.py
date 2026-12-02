from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager
from pathlib import Path

import pytest

from metrics_book.anfra_check.__main__ import main as check_main
from metrics_book.anfra_check.check import Finding
from metrics_book.anfra_check.check import check_root as inspect_anfra
from metrics_book.anfra_check.container import serving as start_serving
from metrics_book.anfra_check.dialect import Finding as CompileFinding
from metrics_book.anfra_check.dialect import golden_query_failures as compile_queries


@pytest.fixture
def check_root(docker_engine: None) -> Callable[..., list[Finding]]:
    return inspect_anfra


@pytest.fixture
def main(docker_engine: None) -> Callable[[Sequence[str] | None], int]:
    return check_main


@pytest.fixture
def golden_query_failures(
    docker_engine: None,
) -> Callable[[Path, str], list[CompileFinding]]:
    return compile_queries


@pytest.fixture
def serving(docker_engine: None) -> Callable[..., AbstractContextManager[str]]:
    return start_serving
