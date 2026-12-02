import shutil
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.project import load_project, parse_yaml


@pytest.fixture(scope="module")
def sample_project_snapshot(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("anonymous") / "demo"
    project = load_project(testkit.project(root, "demo", template="ecommerce"))
    path = project.root / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack.pop("search")
    path.write_text(yaml.safe_dump(stack))
    (project.root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    return project.root


@pytest.fixture
def sample_project(tmp_path: Path, sample_project_snapshot: Path) -> Path:
    return Path(shutil.copytree(sample_project_snapshot, tmp_path / "demo"))
