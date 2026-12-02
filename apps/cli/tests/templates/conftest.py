from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.checks.cerbos import compile_access


@pytest.fixture
def cerbos_compile(docker_engine: None) -> Callable[[Path], str | None]:
    """The Cerbos check's compile, which runs the pinned Cerbos image."""
    return compile_access
