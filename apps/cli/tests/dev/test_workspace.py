from pathlib import Path

import pytest

from metrics_book.dev import DevError
from metrics_book.dev.workspace import SHIPPED, locate


def test_a_project_is_found_from_its_folder_and_from_below(acme: Path) -> None:
    (acme / "semantic" / "models").mkdir(parents=True, exist_ok=True)

    for start in (acme, acme / "semantic" / "models"):
        workspace = locate(start)

        assert workspace.project.root == acme.resolve()
        assert workspace.project.stack.name == "acme"
        assert workspace.core_root is None
        assert workspace.stack_files == SHIPPED


def test_at_the_core_it_is_the_example_project_built_from_the_checkout() -> None:
    # Only the checkout that supplies the running package is implicitly trusted.
    core = Path(__file__).resolve().parents[4]
    for start in (core, core / "apps"):
        workspace = locate(start)

        assert workspace.project.root == (core / "examples" / "ecommerce").resolve()
        assert workspace.core_root == core.resolve()
        assert workspace.stack_files == core.resolve() / "stack"


def test_inside_the_example_project_it_is_that_project() -> None:
    core = Path(__file__).resolve().parents[4]
    workspace = locate(core / "examples" / "ecommerce")

    assert workspace.project.stack.name == "ecommerce_example"
    assert workspace.core_root == core.resolve()


def test_core_names_a_checkout_for_a_project_outside_it(acme: Path, core: Path) -> None:
    workspace = locate(acme, core)

    assert workspace.project.root == acme.resolve()
    assert workspace.core_root == core.resolve()
    assert workspace.stack_files == core.resolve() / "stack"


def test_core_that_is_no_checkout_of_the_core_is_refused(
    acme: Path, tmp_path: Path
) -> None:
    (tmp_path / "elsewhere").mkdir()

    with pytest.raises(DevError, match=r"is not a checkout of the Metrics Book core"):
        locate(acme, tmp_path / "elsewhere")


def test_outside_a_project_and_the_core_it_says_what_to_run(tmp_path: Path) -> None:
    (tmp_path / "notes").mkdir()

    with pytest.raises(DevError, match=r"no stack\.yml in .*notes.*mb init"):
        locate(tmp_path / "notes")


def test_a_project_that_does_not_load_is_refused_with_the_reason(acme: Path) -> None:
    (acme / "stack.yml").write_text("format: 2\n")

    with pytest.raises(DevError, match=r"^stack\.yml: format is 2"):
        locate(acme)


def test_explicit_core_can_select_its_example_from_its_own_root(core: Path) -> None:
    workspace = locate(core, core)
    assert workspace.project.root == (core / "examples/ecommerce").resolve()
    assert workspace.core_root == core.resolve()
