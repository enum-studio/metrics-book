from pathlib import Path

import testkit
from upgrade_support import commit

from metrics_book.assets import ASSETS
from metrics_book.upgrade import apply_upgrade, plan_upgrade

MACRO = "transform/macros/json_values.sql"
CHANGELOG = "## 0.1.0 (2026-11-18)\nInitial release\n"


def older_project(tmp_path: Path) -> Path:
    """A project as an earlier core left it, on core 0.0.1."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("core: 0.1.0", "core: 0.0.1"))
    return root


def test_upgrade_writes_the_json_macros_a_project_lacks(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    (root / MACRO).unlink()
    commit(root)
    apply_upgrade(root, plan_upgrade(root, "0.1.0", changelog_text=CHANGELOG))
    assert (root / MACRO).read_text() == (
        ASSETS / "project/json_values.sql"
    ).read_text()


def test_upgrade_keeps_the_projects_own_json_macros(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    own = "{# The project's own copy #}\n"
    (root / MACRO).write_text(own)
    commit(root)
    apply_upgrade(root, plan_upgrade(root, "0.1.0", changelog_text=CHANGELOG))
    assert (root / MACRO).read_text() == own
