"""A template owns its labelled rows of the evaluator exceptions seed, never the
project's own."""

from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.output.refusal import RefusalError
from metrics_book.templates import TemplateError
from metrics_book.templates.evaluator_exceptions import (
    FILE,
    HEADER,
    exception_problems,
    reconcile_exceptions,
    source_rows,
    undo_exceptions,
)
from metrics_book.templates.library import Part, Template

OWN = "fct_model_fanout,parent,dim_own__things,The project's reason,\n"
ROW = "fct_model_fanout,parent,fct_shop_base__orders,Dimensions read it,shop@1\n"


def template(root: Path, rows: str = ROW) -> Template:
    (root / "exceptions.csv").write_text(HEADER + rows)
    part = Part("evaluator_exceptions", "exceptions.csv", FILE, "evaluator_exceptions")
    return Template("shop", 1, "", (part,), root)


DISABLED = """\
seeds:
  dbt_project_evaluator:
    dbt_project_evaluator_exceptions:
      +enabled: false
"""


def project(root: Path, text: str, dbt_project: str = DISABLED) -> Path:
    (root / FILE).parent.mkdir(parents=True)
    (root / FILE).write_text(text)
    (root / "transform/dbt_project.yml").write_text(dbt_project)
    return root


def test_init_writes_the_header_the_template_rows_follow() -> None:
    assert (ASSETS / "project/evaluator_exceptions.csv").read_text() == HEADER


def test_install_appends_the_rows_and_removal_keeps_the_projects(
    tmp_path: Path,
) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template")
    root = project(tmp_path / "project", HEADER + OWN)
    changes, edits = reconcile_exceptions(root, shop, ())
    assert changes == {FILE: HEADER + OWN + ROW}
    (root / FILE).write_text(HEADER + OWN + ROW)
    assert exception_problems(root, shop, edits) == []
    assert reconcile_exceptions(root, shop, edits) == ({}, edits)
    assert undo_exceptions(root, shop, edits, force=False) == {FILE: HEADER + OWN}


def test_a_changed_template_row_is_refused_unless_forced(tmp_path: Path) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template")
    root = project(tmp_path / "project", HEADER)
    _, edits = reconcile_exceptions(root, shop, ())
    (root / FILE).write_text(HEADER + ROW.replace("Dimensions", "Edited"))
    assert exception_problems(root, shop, edits)
    with pytest.raises(TemplateError, match="changed since installed"):
        undo_exceptions(root, shop, edits, force=False)
    assert undo_exceptions(root, shop, edits, force=True) == {FILE: HEADER}


def test_an_unlabelled_template_row_is_refused(tmp_path: Path) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template", OWN)
    root = project(tmp_path / "project", HEADER)
    with pytest.raises(TemplateError, match="label every row"):
        reconcile_exceptions(root, shop, ())


def test_rows_an_earlier_version_labelled_are_replaced_then_removed(
    tmp_path: Path,
) -> None:
    (tmp_path / "template").mkdir()
    root = project(tmp_path / "project", HEADER + OWN)
    first = template(tmp_path / "template")
    changes, edits = reconcile_exceptions(root, first, ())
    (root / FILE).write_text(changes[FILE])

    second = replace(first, version=2)
    newer = ROW.replace("shop@1", "shop@2").replace("Dimensions", "Newer")
    (tmp_path / "template/exceptions.csv").write_text(HEADER + newer)
    changes, later = reconcile_exceptions(root, second, edits)
    # One row of the template, the new one: no duplicate beside the old.
    assert changes == {FILE: HEADER + OWN + newer}
    (root / FILE).write_text(changes[FILE])
    assert exception_problems(root, second, later) == []

    assert undo_exceptions(root, second, later, force=False) == {FILE: HEADER + OWN}
    # A project still on version 1 rows removes them too.
    (root / FILE).write_text(HEADER + ROW + OWN)
    assert undo_exceptions(root, first, edits, force=False) == {FILE: HEADER + OWN}


def test_a_project_that_keeps_the_packages_seed_is_refused(tmp_path: Path) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template")
    kept = {
        "seeds: {}\n": "unset",
        "name: acme\n": "unset",
        "seeds:\n  dbt_project_evaluator:\n    dbt_project_evaluator_exceptions:\n"
        "      +enabled: true\n": "+enabled: True",
    }
    for text, found in kept.items():
        root = project(tmp_path / f"p{len(text)}", HEADER, text)
        with pytest.raises(RefusalError) as refused:
            reconcile_exceptions(root, shop, ())
        (refusal,) = refused.value.refusals
        assert refusal.code == "template.package_seed_enabled"
        assert refusal.field == "transform/dbt_project.yml"
        assert refusal.value == found
        suggestion = refusal.suggestion or ""
        assert "dbt_project_evaluator_exceptions: +enabled: false" in suggestion


@pytest.mark.parametrize("key", ["+enabled", "enabled"])
def test_either_enabled_spelling_disables_the_packages_seed(
    tmp_path: Path, key: str
) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template")
    root = project(tmp_path / "p", HEADER, DISABLED.replace("+enabled", key))
    changes, _ = reconcile_exceptions(root, shop, ())
    assert changes == {FILE: HEADER + ROW}


@pytest.mark.parametrize("broken", ["missing", "invalid"])
def test_an_unreadable_or_invalid_dbt_project_is_its_own_error(
    tmp_path: Path, broken: str
) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template")
    root = project(tmp_path / "p", HEADER)
    if broken == "missing":
        (root / "transform/dbt_project.yml").unlink()
    else:
        (root / "transform/dbt_project.yml").write_text("seeds: [unclosed\n")
    with pytest.raises(TemplateError, match="cannot be") as refused:
        reconcile_exceptions(root, shop, ())
    assert "not disabled" not in str(refused.value)
    assert "transform/dbt_project.yml" in str(refused.value)


def test_the_templates_own_source_must_name_its_exact_version(
    tmp_path: Path,
) -> None:
    (tmp_path / "template").mkdir()
    shop = template(tmp_path / "template", ROW.replace("shop@1", "shop@0"))
    with pytest.raises(TemplateError, match="shop@1"):
        source_rows(shop, "exceptions.csv")
