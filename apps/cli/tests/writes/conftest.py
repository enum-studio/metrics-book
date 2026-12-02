from pathlib import Path

import pytest
from testkit.projects import project
from writes_support import declarations, write


@pytest.fixture
def declared(tmp_path: Path) -> Path:
    root = project(tmp_path / "project", template="ecommerce")
    for path, document in declarations().items():
        write(root, path, document)
    return root
