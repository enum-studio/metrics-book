"""labels.yml, the labels: slots of each resource format, and the labels check."""

import json
from pathlib import Path

import pytest

from metrics_book.checks.labels import check_root, is_label_input
from metrics_book.project import ProjectError, schema_errors, validate
from metrics_book.project.label_uses import label_uses
from metrics_book.project.labels import load_labels

DECLARED = """labels:
  shopify:
    description: Data from the Shopify store.
    applies_when: Label what is built on Shopify data.
  marketing:
    description: Campaigns and attribution.
    applies_when: Label marketing work.
    color: violet
"""


def project(tmp_path: Path, files: dict[str, str]) -> Path:
    (tmp_path / "stack.yml").write_text("format: 1\n")
    for relative, text in {"labels.yml": DECLARED, **files}.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text)
    return tmp_path


def codes(findings: list[dict[str, object]]) -> list[tuple[object, object, object]]:
    return [(each["code"], each["field"], each["value"]) for each in findings]


def test_labels_yml_declares_each_label_with_when_to_use_it(tmp_path: Path) -> None:
    labels = load_labels(project(tmp_path, {}))

    assert sorted(labels) == ["marketing", "shopify"]
    assert labels["marketing"].color == "violet"
    assert labels["shopify"].applies_when.startswith("Label what")


def test_a_project_without_labels_yml_declares_none(tmp_path: Path) -> None:
    assert load_labels(tmp_path) == {}


@pytest.mark.parametrize(
    ("document", "field"),
    [
        ({"labels": {"x": {"description": "d"}}}, "labels.yml:labels.x"),
        (
            {"labels": {"Shopify": {"description": "d", "applies_when": "a"}}},
            "labels.yml:labels",
        ),
        (
            {"labels": {"x": {"description": "d", "applies_when": "a", "c": 1}}},
            "labels.yml:labels.x",
        ),
        (
            {
                "labels": {
                    f"l{n}": {"description": "d", "applies_when": "a"}
                    for n in range(201)
                }
            },
            "labels.yml:labels",
        ),
        (
            {"labels": {"x": {"description": "d", "applies_when": "a", "color": "x"}}},
            "labels.yml:labels.x.color",
        ),
    ],
)
def test_a_malformed_labels_yml_is_refused_naming_the_key(
    document: object, field: str
) -> None:
    with pytest.raises(ProjectError) as raised:
        validate("labels.yml", document, "labels")
    assert raised.value.field == field


@pytest.mark.parametrize(
    "schema", ["page", "alert", "action", "record_type", "term", "apps_meta"]
)
def test_each_resource_schema_refuses_a_label_that_is_not_a_name(schema: str) -> None:
    document: dict[str, object] = (
        {"apps": {"r.anfra": {"labels": ["Bad Name"]}}}
        if schema == "apps_meta"
        else {"labels": ["Bad Name"]}
    )
    errors = [
        error
        for error in schema_errors(document, schema)
        if "labels" in error.absolute_path
    ]
    assert errors


def test_the_check_passes_declared_labels_in_every_slot(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "pages/sales/overview.yml": "page: Overview\nlabels: [shopify]\n",
            "alerts/down.yml": "metric: x\nlabels: [marketing]\n",
            "terms/cohort.md": "---\nname: Cohort\nlabels: [marketing]\n---\nBody\n",
            "syncs.yml": "version: 1\nsyncs:\n  - name: crm\n    labels: [shopify]\n",
            "pipelines/shop/__init__.py": "",
            "pipelines/shop/catalog.json": json.dumps({"labels": ["shopify"]}),
            "semantic/apps/_meta.yaml": (
                "folders:\n  sales/: {labels: [marketing]}\n"
                "apps:\n  sales/report.anfra: {labels: [shopify]}\n"
            ),
            "semantic/datasets/shop.dataset.aml": (
                "@tag('label:shopify')\nDataset shop {\n  label: 'Shop'\n"
                "  models: []\n}\n"
            ),
            "transform/models/marts.yml": (
                "version: 2\nmodels:\n  - name: orders\n"
                "    config: {meta: {labels: [shopify]}}\n"
                "sources:\n  - name: shop\n    meta: {labels: [shopify]}\n"
                "    tables:\n      - name: orders\n"
                "        config: {meta: {labels: [marketing]}}\n"
            ),
        },
    )

    assert check_root(root) == []
    found = {use.resource: use.labels for use in label_uses(root).uses}
    assert found["page:sales/overview"] == ("shopify",)
    assert found["alert:down"] == ("marketing",)
    assert found["term:cohort"] == ("marketing",)
    assert found["sync:crm"] == ("shopify",)
    assert found["pipeline:shop"] == ("shopify",)
    assert found["report_folder:sales"] == ("marketing",)
    assert found["report:sales/report.anfra"] == ("shopify",)
    assert found["dataset:shop"] == ("shopify",)
    assert found["dbt_model:orders"] == ("shopify",)
    assert found["dbt_source:shop"] == ("shopify",)
    assert found["dbt_source:shop.orders"] == ("marketing",)


def test_an_undeclared_label_is_refused_with_the_nearest_declared_one(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "pages/overview.yml": "page: Overview\nlabels: [shopfy, finance]\n",
            "semantic/datasets/d.dataset.aml": (
                "@tag('label:marketin')\nDataset d {\n  label: 'D'\n  models: []\n}\n"
            ),
        },
    )

    findings = check_root(root)

    assert codes(findings) == [
        ("labels.undeclared", "semantic/datasets/d.dataset.aml:dataset d", "marketin"),
        ("labels.undeclared", "pages/overview.yml:labels", "shopfy"),
        ("labels.undeclared", "pages/overview.yml:labels", "finance"),
    ]
    assert findings[0]["line"] == 1
    assert findings[0]["suggestion"] == "Use marketing, the nearest declared label."
    assert findings[1]["suggestion"] == "Use shopify, the nearest declared label."
    assert "Declare it in labels.yml: labels: {finance:" in str(
        findings[2]["suggestion"]
    )


def test_a_malformed_label_and_a_misplaced_one_are_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/d.dataset.aml": (
                "@tag('label:Shopify')\nDataset d {\n  label: 'D'\n  models: []\n}\n"
            ),
            "transform/models/m.yml": (
                "version: 2\nmodels:\n  - name: orders\n    labels: [shopify]\n"
                "    columns:\n      - name: id\n        meta: {labels: [shopify]}\n"
            ),
        },
    )

    assert codes(check_root(root)) == [
        ("labels.misplaced", "transform/models/m.yml:models[0].labels", "labels"),
        (
            "labels.misplaced",
            "transform/models/m.yml:models[0].columns[0].meta.labels",
            "labels",
        ),
        ("labels.invalid", "semantic/datasets/d.dataset.aml:dataset d", "Shopify"),
    ]


def test_labels_in_dbt_project_yml_meta_are_refused(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "transform/dbt_project.yml": (
                "name: shop\nmodels:\n  shop:\n    marts:\n"
                "      +meta: {owner: me, labels: [shopify]}\n"
                "seeds:\n  +meta: {labels: [shopify]}\n"
            ),
        },
    )

    assert codes(check_root(root)) == [
        (
            "labels.misplaced",
            "transform/dbt_project.yml:models.shop.marts.+meta.labels",
            "labels",
        ),
        ("labels.misplaced", "transform/dbt_project.yml:seeds.+meta.labels", "labels"),
    ]


def test_a_malformed_labels_yml_fails_the_check_once(tmp_path: Path) -> None:
    root = project(tmp_path, {"labels.yml": "labels:\n  x: {description: d}\n"})

    assert codes(check_root(root)) == [
        ("labels.invalid", "labels.yml:labels.x", "dict")
    ]


def test_the_check_runs_for_every_file_that_can_hold_a_label(tmp_path: Path) -> None:
    root = project(tmp_path, {})

    for relative in (
        "labels.yml",
        "syncs.yml",
        "pages/a.yml",
        "semantic/datasets/a.dataset.aml",
        "transform/models/a.yml",
        "pipelines/a/catalog.json",
        "terms/a.md",
    ):
        assert is_label_input(root / relative), relative
    assert not is_label_input(root / "stack.yml")
