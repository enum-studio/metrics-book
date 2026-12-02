import sys
from collections.abc import Callable
from pathlib import Path

import pytest
from sample_data_support import Rows, generate

# The template's sample data is copied into a project's pipelines/, not installed
# as a workspace package, so the tests import it from beside them.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture(scope="session")
def generate_rows() -> Callable[..., Rows]:
    return generate


@pytest.fixture(scope="session")
def rows() -> Rows:
    """The full history at scale 1, where every pattern has enough rows to show."""
    return generate(seed=42, scale=1.0)
