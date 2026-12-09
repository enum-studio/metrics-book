from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from templates_support import install, run_templates, snapshot

from metrics_book.project.warehouse_drops import load_drops
from metrics_book.templates.drops import removal_entry
from metrics_book.templates.library import find_template
from metrics_book.templates.lock import read_drop_records, read_lock, write_lock

MODELS = "transform/models/templates/ecommerce"
ORDER_MODEL = "orders_base/staging/stg_orders_base__orders.sql"
SAMPLE_MODEL = "orders_base/staging/stg_orders_base__sample_ecommerce_orders.sql"
SOURCES = f"{MODELS}/sources/sample_ecommerce/sources.yml"


def restore_flat_paths(project: Path) -> dict[str, str]:
    """Start from a current install with the paths an older mb locked."""
    installed = read_lock(project)
    ecommerce = installed["ecommerce"]
    files = dict(ecommerce.files)
    moved: dict[str, str] = {}
    for path, digest in ecommerce.files.items():
        if not path.startswith(f"{MODELS}/"):
            continue
        group, _, relative = path.removeprefix(f"{MODELS}/").partition("/")
        # A flat install had no group folders, so a file of the group folder
        # itself, such as its README.md, has no former path.
        if group not in {"base_packages", "high_level_packages"} or "/" not in relative:
            continue
        previous = f"{MODELS}/{relative}"
        old = project / previous
        old.parent.mkdir(parents=True, exist_ok=True)
        (project / path).rename(old)
        del files[path]
        files[previous] = digest
        moved[previous] = path
    installed["ecommerce"] = replace(ecommerce, files=files)
    write_lock(project, installed)
    assert f"{MODELS}/{ORDER_MODEL}" in moved
    assert any("/ecommerce_high_level/" in path for path in moved)
    return moved


@pytest.mark.parametrize("sample_removed", [False, True])
def test_install_relocates_all_clean_flat_ecommerce_models(
    tmp_path: Path, sample_removed: bool
) -> None:
    project = testkit.project(tmp_path / "relocate")
    result = install(project)
    assert result.exit_code == 0, result.output
    if sample_removed:
        result = run_templates("remove", project, "--sample-only")
        assert result.exit_code == 0, result.output
    expected_lock = read_lock(project)
    drops = load_drops(project)
    drop_records = read_drop_records(project)
    moved = restore_flat_paths(project)
    original_sql = sorted(path.name for path in (project / MODELS).rglob("*.sql"))
    assert (f"{MODELS}/{SAMPLE_MODEL}" in moved) is not sample_removed

    before = snapshot(project)
    dry = install(project, "--dry-run", "--json")
    assert dry.exit_code == 0, dry.output
    assert f"{MODELS}/{ORDER_MODEL}" in dry.stdout
    assert f"{MODELS}/base_packages/{ORDER_MODEL}" in dry.stdout
    assert snapshot(project) == before

    result = install(project)
    assert result.exit_code == 0, result.output
    assert read_lock(project) == expected_lock
    check = install(project, "--check")
    assert check.exit_code == 0, check.output
    assert all(not (project / path).exists() for path in moved)
    assert all((project / path).is_file() for path in moved.values())
    current_sql = sorted(path.name for path in (project / MODELS).rglob("*.sql"))
    assert current_sql == original_sql
    assert len(current_sql) == len(set(current_sql))
    assert (project / SOURCES).is_file() is not sample_removed
    assert load_drops(project) == drops
    assert read_drop_records(project) == drop_records


def test_install_refuses_a_changed_flat_ecommerce_model_transactionally(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "edited")
    result = install(project)
    assert result.exit_code == 0, result.output
    moved = restore_flat_paths(project)
    previous = f"{MODELS}/{ORDER_MODEL}"
    (project / previous).write_text("select 'project edit' as message\n")
    before = snapshot(project)

    result = install(project)

    assert result.exit_code == 1
    assert f"{previous}: changed since installed" in result.stderr
    assert not (project / moved[previous]).exists()
    assert snapshot(project) == before


def test_remove_keeps_the_reviewed_drop_inventory_for_an_old_flat_install(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "remove")
    result = install(project)
    assert result.exit_code == 0, result.output
    template = find_template("ecommerce")
    expected = removal_entry(
        project, template, set(read_lock(project)["ecommerce"].files), set()
    )
    assert expected is not None
    assert ("staging", Path(ORDER_MODEL).stem) in expected.relations
    restore_flat_paths(project)

    result = run_templates("remove", project)

    assert result.exit_code == 0, result.output
    [removed] = load_drops(project)
    assert removed.schemas == expected.schemas
    assert removed.relations == expected.relations
