"""A reader over AML text written to a temp file."""

from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import AmlBlock, read_aml


@pytest.fixture
def read(tmp_path: Path) -> Callable[[str], tuple[AmlBlock, ...]]:
    def read_text(text: str) -> tuple[AmlBlock, ...]:
        path = tmp_path / "file.model.aml"
        path.write_text(text)
        return read_aml(path)

    return read_text
