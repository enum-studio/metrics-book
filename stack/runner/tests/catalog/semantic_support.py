"""Share the template fixture build while keeping catalog writers private."""

from pathlib import Path

import pytest
import testkit


@pytest.fixture
def template_semantic_state() -> Path:
    return testkit.semantic()
