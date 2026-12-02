"""The ecommerce template declares its labels as a labelled block of labels.yml and
labels its own resources by area (docs/decisions/labels.md)."""

import json
import subprocess
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import install, run_templates

from metrics_book.checks.labels import check_root
from metrics_book.project.label_uses import label_uses
from metrics_book.project.labels import load_labels

AREAS = {
    "sales",
    "marketing",
    "customers",
    "inventory",
    "operations",
    "profit",
    "returns",
    "site",
    "shopify",
}


@pytest.fixture
def project(tmp_path: Path) -> Path:
    made = testkit.project(tmp_path / "acme")
    assert install(made).exit_code == 0
    return made


def test_install_declares_the_template_labels_and_every_use_is_declared(
    project: Path,
) -> None:
    declared = load_labels(project)

    assert set(declared) == AREAS
    assert {label.template for label in declared.values()} == {"ecommerce@1"}
    assert check_root(project) == []
    kinds = {use.kind for use in label_uses(project).uses if use.labels}
    assert {"dbt_model", "dbt_source", "dataset", "model", "metric"} <= kinds


def test_each_area_is_used_and_shopify_marks_what_comes_from_the_store(
    project: Path,
) -> None:
    used = {label for use in label_uses(project).uses for label in use.labels if label}
    assert used == AREAS
    shopified = {
        use.name
        for use in label_uses(project).uses
        if "shopify" in use.labels and use.kind == "dbt_source"
    }
    assert "sample_ecommerce" in shopified
    assert "sample_ecommerce.orders" in shopified
    assert "sample_ecommerce.ad_spend" not in shopified


def test_install_keeps_the_projects_own_labels_and_removal_leaves_them(
    tmp_path: Path,
) -> None:
    made = testkit.project(tmp_path / "acme")
    (made / "labels.yml").write_text(
        "# mine\nlabels:\n  mine:\n    description: Ours.\n    applies_when: Always.\n"
    )

    assert install(made).exit_code == 0
    assert set(load_labels(made)) == {"mine", *AREAS}
    assert (made / "labels.yml").read_text().startswith("# mine\nlabels:\n  mine:")

    assert run_templates("remove", made, "--keep-data").exit_code == 0
    assert (made / "labels.yml").read_text() == (
        "# mine\nlabels:\n  mine:\n    description: Ours.\n    applies_when: Always.\n"
    )


def test_the_template_block_survives_the_projects_formatter(tmp_path: Path) -> None:
    made = testkit.project(tmp_path / "acme")
    own = (
        "# mine\nlabels:\n  mine:\n    description: Ours.\n    applies_when: Always.\n"
    )
    (made / "labels.yml").write_text(own)
    assert install(made).exit_code == 0
    installed = (made / "labels.yml").read_text()

    prettier = Path(__file__).parents[4] / "node_modules/.bin/prettier"
    config = Path(__file__).parents[4] / ".prettierrc"
    args = [str(prettier), "--write", str(made / "labels.yml")]
    if config.is_file():
        args[1:1] = ["--config", str(config)]
    subprocess.run(args, check=True, capture_output=True)

    assert (made / "labels.yml").read_text() == installed
    assert run_templates("remove", made, "--keep-data").exit_code == 0
    assert (made / "labels.yml").read_text() == own


def test_removal_leaves_an_empty_labels_file_that_passes_the_check(
    project: Path,
) -> None:
    removed = run_templates("remove", project, "--keep-data")

    assert removed.exit_code == 0, removed.stderr
    text = (project / "labels.yml").read_text()
    assert yaml.safe_load(text) == {"labels": {}}
    assert "template:ecommerce" not in text
    assert check_root(project) == []


def test_removal_keeps_a_template_label_a_project_resource_still_carries(
    project: Path,
) -> None:
    for number in range(8):
        (project / f"transform/models/mine_{number}.yml").write_text(
            f"models:\n  - name: mine_{number}\n    config:\n"
            "      meta:\n        labels: [sales]\n"
        )

    removed = run_templates("remove", project, "--keep-data", "--json")

    assert removed.exit_code == 0, removed.stderr
    body = json.loads(removed.stdout)
    assert sorted(body["kept_labels"]["sales"]) == [
        f"dbt_model:mine_{number}" for number in range(8)
    ]
    text = (project / "labels.yml").read_text()
    assert "template:" not in text
    assert set(load_labels(project)) == {"sales"}
    assert check_root(project) == []


def test_removal_names_each_kept_label_in_its_text(project: Path) -> None:
    (project / "transform/models/mine.yml").write_text(
        "models:\n  - name: mine\n    config:\n      meta:\n        labels: [sales]\n"
    )

    removed = run_templates("remove", project, "--keep-data")

    assert removed.exit_code == 0, removed.stderr
    assert (
        "Kept label sales in labels.yml as the project's own: dbt_model:mine "
        "still carry it." in removed.stdout
    )


def test_install_refuses_a_project_label_the_template_would_replace(
    tmp_path: Path,
) -> None:
    made = testkit.project(tmp_path / "acme")
    (made / "labels.yml").write_text(
        "labels:\n  sales:\n    description: Ours.\n    applies_when: Always.\n"
    )

    result = install(made)

    assert result.exit_code != 0
    assert "sales" in result.stderr
    assert (made / "labels.yml").read_text().count("sales:") == 1


def test_the_sample_pipeline_has_the_same_labels_in_both_catalog_files() -> None:
    root = Path(__file__).parents[4] / "templates/ecommerce"
    documented = json.loads((root / "source_catalog.json").read_text())
    piped = json.loads((root / "sample_data/sample_ecommerce/catalog.json").read_text())

    assert documented["labels"] == piped["labels"] == ["shopify"]
