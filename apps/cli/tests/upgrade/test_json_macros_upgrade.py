from pathlib import Path

import pytest
import testkit
from upgrade_support import CORE, commit

from metrics_book.assets import ASSETS
from metrics_book.output.refusal import RefusalError
from metrics_book.upgrade import apply_upgrade, plan_upgrade, refuse_macro_conflicts

MACRO = "transform/macros/json_values.sql"
CHANGELOG = f"## {CORE} (2026-11-18)\nInitial release\n"


def older_project(tmp_path: Path) -> Path:
    """A project as an earlier core left it, on core 0.0.1."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", "core: 0.0.1"))
    return root


def upgrade(root: Path) -> None:
    apply_upgrade(root, plan_upgrade(root, CORE, changelog_text=CHANGELOG))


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


def refused_upgrade(root: Path) -> RefusalError:
    commit(root)
    with pytest.raises(RefusalError) as refused:
        upgrade(root)
    return refused.value


def test_conflict_check_matches_the_plus_trim_form(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    own = root / "transform/macros/my_json.sql"
    own.write_text("{%+ macro json_value_text(a) -%}x{%- endmacro %}\n")
    refusal = refused_upgrade(root).refusals[0]
    assert refusal.field == "transform/macros/my_json.sql"
    assert "json_value_text" in refusal.rule


def test_conflict_check_ignores_a_commented_out_macro(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    own = root / "transform/macros/my_json.sql"
    own.write_text(
        "{# {% macro json_value_text(a) -%}x{%- endmacro %}\n"
        "   {% macro unnest_json_array(a) %}{% endmacro %} #}\n"
    )
    commit(root)
    upgrade(root)
    assert (root / MACRO).read_text() == (
        ASSETS / "project/json_values.sql"
    ).read_text()


def test_conflict_check_scans_every_macro_path(tmp_path: Path) -> None:
    root = older_project(tmp_path)
    project = root / "transform/dbt_project.yml"
    project.write_text(project.read_text() + 'macro-paths: ["macros", "more_macros"]\n')
    own = root / "transform/more_macros/nested/my_json.sql"
    own.parent.mkdir(parents=True)
    own.write_text("{% macro json_value_text(a) %}x{% endmacro %}\n")
    refusal = refused_upgrade(root).refusals[0]
    assert refusal.field == "transform/more_macros/nested/my_json.sql"


@pytest.mark.parametrize("folder", ["link/..", "../outside", "/outside"])
def test_conflict_check_never_reads_a_macro_path_outside_the_project(
    tmp_path: Path, folder: str
) -> None:
    # A link's ".." resolves from the link's target, so "link/.." would walk
    # the folder above that target, here one holding a clashing macro.
    root = older_project(tmp_path)
    outside = tmp_path / "outside"
    (outside / "deep").mkdir(parents=True)
    (outside / "clash.sql").write_text(
        "{% macro json_value_text(a) %}x{% endmacro %}\n"
    )
    (root / "transform/link").symlink_to(outside / "deep")
    project = root / "transform/dbt_project.yml"
    project.write_text(project.read_text() + f'macro-paths: ["macros", "{folder}"]\n')
    # Reaching outside would refuse on clash.sql; the check reads nothing there.
    refuse_macro_conflicts(root)


def test_conflict_check_refuses_a_linked_macro_file_without_following_it(
    tmp_path: Path,
) -> None:
    root = older_project(tmp_path)
    outside = tmp_path / "outside.sql"
    outside.write_text("{% macro json_value_text(a) %}x{% endmacro %}\n")
    (root / "transform/macros/linked.sql").symlink_to(outside)
    refusal = refused_upgrade(root).refusals[0]
    assert refusal.code == "brand.symlink"
    assert "linked.sql" in refusal.field


def test_a_linked_json_macro_file_is_not_skipped_as_unchanged(
    tmp_path: Path,
) -> None:
    root = older_project(tmp_path)
    project = root / "transform/dbt_project.yml"
    project.write_text(project.read_text() + 'macro-paths: ["other_macros"]\n')
    (root / "transform/other_macros").mkdir()
    shipped = root / "elsewhere.sql"
    shipped.write_text((ASSETS / "project/json_values.sql").read_text())
    (root / MACRO).unlink()
    (root / MACRO).symlink_to(shipped)
    refusal = refused_upgrade(root).refusals[0]
    assert refusal.code == "brand.symlink"
    assert refusal.field.endswith("json_values.sql")
    assert shipped.read_text() == (ASSETS / "project/json_values.sql").read_text()
