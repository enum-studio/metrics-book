"""Which semantic folder a path is in, and which changes call for the anfra check."""

from pathlib import Path

import pytest
from anfra_check_support import write

from metrics_book.checks.registry import checks_for
from metrics_book.semantic_roots import semantic_root_of

TEMPLATE = "templates/ecommerce/semantic"


@pytest.fixture(autouse=True)
def a_template_and_some_decoys(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write(tmp_path / "templates/ecommerce/template.yml", "")
    write(tmp_path / "stack/probe/project/models/m.model.aml", "")
    write(tmp_path / "docs/semantic/notes.md", "")
    monkeypatch.chdir(tmp_path)


@pytest.mark.parametrize(
    ("path", "root"),
    [
        (f"{TEMPLATE}/datasets/d.dataset.aml", TEMPLATE),
        (f"{TEMPLATE}/.claude/skills/aml/x.aml", TEMPLATE),
        (TEMPLATE, TEMPLATE),
        ("stack/probe/project/models/m.model.aml", None),
        ("docs/semantic/notes.md", None),
        ("semantic/models/m.model.aml", None),
    ],
)
def test_a_root_is_a_semantic_folder_beside_a_template_yml(
    path: str, root: str | None
) -> None:
    assert semantic_root_of(Path(path)) == (Path(root) if root else None)


def test_a_root_is_also_a_semantic_folder_beside_a_stack_yml() -> None:
    write(Path("stack.yml"), "")

    assert semantic_root_of(Path("semantic/apps/sales.html")) == Path("semantic")


def names(*paths: str) -> set[str]:
    return {check.name for check in checks_for([Path(p) for p in paths], all=False)}


@pytest.mark.parametrize(
    "path",
    [
        f"{TEMPLATE}/models/m.model.aml",
        f"{TEMPLATE}/apps/sales.html",
        f"{TEMPLATE}/apps/_meta.yaml",
    ],
)
def test_an_aml_file_or_anything_in_a_roots_apps_calls_for_the_check(
    path: str,
) -> None:
    assert "anfra_validate" in names(path)


def test_other_files_do_not() -> None:
    assert "anfra_validate" not in names(
        f"{TEMPLATE}/terms.md", f"{TEMPLATE}/scripts/dev.py", "docs/a.html"
    )


def test_a_templates_metric_tree_calls_for_the_semantics_check_with_all_only() -> None:
    tree = f"{TEMPLATE}/metric_tree.yml"

    assert "template_semantics" not in names(tree)
    assert "template_semantics" in {
        check.name for check in checks_for([Path(tree)], all=True)
    }
