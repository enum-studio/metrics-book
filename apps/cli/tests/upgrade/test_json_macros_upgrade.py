from pathlib import Path

import pytest
import testkit
from upgrade_support import commit

from metrics_book.assets import ASSETS
from metrics_book.output.refusal import RefusalError
from metrics_book.upgrade import apply_upgrade, plan_upgrade

MACRO = "transform/macros/json_values.sql"
CHANGELOG = "## 0.1.0 (2026-11-18)\nInitial release\n"


def older_project(tmp_path: Path) -> Path:
    """A project as an earlier core left it, on core 0.0.1."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("core: 0.1.0", "core: 0.0.1"))
    return root


def upgrade(root: Path) -> None:
    apply_upgrade(root, plan_upgrade(root, "0.1.0", changelog_text=CHANGELOG))


def test_upgrade_writes_the_json_macros_a_project_lacks(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    (root / MACRO).unlink()
    commit(root)
    upgrade(root)
    assert (root / MACRO).read_text() == (
        ASSETS / "project/json_values.sql"
    ).read_text()


def test_upgrade_rewrites_an_edited_json_macro_file_to_the_cores(
    tmp_path: Path,
) -> None:
    root = older_project(tmp_path)
    (root / MACRO).write_text("{# Edited by the project #}\n")
    commit(root)
    upgrade(root)
    assert (root / MACRO).read_text() == (
        ASSETS / "project/json_values.sql"
    ).read_text()


@pytest.mark.parametrize("name", ["unnest_json_array", "json_value_text"])
def test_upgrade_refuses_a_project_macro_with_a_core_macro_name(
    tmp_path: Path, name: str
) -> None:
    root = older_project(tmp_path)
    own = root / "transform/macros/my_json.sql"
    own.write_text(f"{{% macro {name}(a) -%}}{{{{ a }}}}{{%- endmacro %}}\n")
    (root / MACRO).write_text("{# Edited by the project #}\n")
    commit(root)
    with pytest.raises(RefusalError) as refused:
        upgrade(root)
    refusal = refused.value.refusals[0]
    assert refusal.code == "project.unusable"
    assert refusal.field == "transform/macros/my_json.sql"
    assert name in refusal.rule
    assert refusal.suggestion is not None
    assert "rename the macro" in refusal.suggestion
    # Nothing was written: the core file is still the project's.
    assert (root / MACRO).read_text() == "{# Edited by the project #}\n"
    assert "core: 0.0.1" in (root / "stack.yml").read_text()
