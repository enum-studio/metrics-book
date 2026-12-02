from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.checks.metric_values import Finding
from metrics_book.checks.metric_values import check_root as inspect_metrics


@pytest.fixture
def check_root(docker_engine: None) -> Callable[[Path], list[Finding]]:
    return inspect_metrics
