"""The pivot block: mb check's refusals and the page catalog's dataset."""

import json
from pathlib import Path

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

# A second dataset over the same model with a metric of its own, and a model
# no dataset shares with partners.
SITE = (
    "Model visits { dimension id { type: 'text' primary_key: true } "
    "dimension source { type: 'text' } }\n"
    "Dataset site { models: [partners] "
    "metric total_visits { type: 'number' } "
    "metric active_partners { type: 'number' } }\n"
    "Dataset ledger { models: [partners] metric active_partners { type: 'number' } }\n"
    "Dataset traffic { models: [visits] metric sessions { type: 'number' } }"
)


def write_pivot(root: Path, pivot: dict[str, object]) -> None:
    document = {
        "page": "Partners overview",
        "filters": ["period"],
        "sections": [{"blocks": [{"pivot": pivot}]}],
    }
    (root / "pages/partners/overview.yml").write_text(yaml.safe_dump(document))


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def pivot_of(root: Path) -> dict[str, object]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    block: dict[str, object] = page["sections"][0]["blocks"][0]["pivot"]
    return block


BASE = {"rows": "partners.country", "columns": "partners.account_manager"}


def test_a_pivot_one_dataset_answers_passes_and_the_catalog_names_it(
    page_project: Path,
) -> None:
    write_pivot(page_project, {**BASE, "metrics": ["number_of_partners"]})
    assert findings(page_project) == []
    pivot = pivot_of(page_project)
    assert pivot["dataset"] == "sales"
    assert pivot["metrics"] == [{"metric": "number_of_partners", "dataset": "sales"}]
    assert pivot["columns"] == "partners.account_manager"


def test_a_pivot_refuses_unknown_dimensions_and_metrics(page_project: Path) -> None:
    write_pivot(
        page_project,
        {"rows": "partners.nation", "columns": "partners.country", "metrics": ["nope"]},
    )
    problems = {p.code: p for p in findings(page_project)}
    assert problems["pages.unknown_dimension"].field.endswith(".pivot.rows")
    assert problems["pages.unknown_dimension"].suggestion == "partners.partner"
    assert problems["pages.unknown_metric"].field.endswith(".pivot.metrics.0")
    # Unknown names are refused once; the dataset rule waits for real names.
    assert "pages.pivot_dataset" not in problems


def test_a_pivot_refuses_the_same_dimension_twice(page_project: Path) -> None:
    write_pivot(
        page_project,
        {
            "rows": "partners.country",
            "columns": "partners.country",
            "metrics": ["number_of_partners"],
        },
    )
    [problem] = findings(page_project)
    assert problem.code == "pages.pivot_same_dimension"
    assert problem.field.endswith(".pivot.columns")
    assert problem.value == "partners.country"
    assert "two different dimensions" in problem.rule
    assert "table" in problem.suggestion


def test_a_pivot_several_datasets_answer_must_name_one(page_project: Path) -> None:
    (page_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(page_project, {**BASE, "metrics": ["active_partners"]})
    [problem] = findings(page_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.dataset")
    assert problem.value == "ledger, site"
    assert problem.suggestion == "Set dataset to ledger or site"
    with pytest.raises(RefusalError):
        page_catalog_json(page_project)

    write_pivot(
        page_project, {**BASE, "metrics": ["active_partners"], "dataset": "site"}
    )
    assert findings(page_project) == []
    assert pivot_of(page_project)["metrics"] == [
        {"metric": "active_partners", "dataset": "site"}
    ]


def test_a_pivot_refuses_a_metric_no_dataset_of_its_dimensions_holds(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(
        page_project,
        {**BASE, "metrics": ["number_of_partners", "sessions"], "dataset": "sales"},
    )
    [problem] = findings(page_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.metrics")
    assert problem.value == "number_of_partners, sessions"
    assert "ledger or sales or site" in problem.suggestion


def test_a_pivot_refuses_dimensions_no_dataset_shares(page_project: Path) -> None:
    (page_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(
        page_project,
        {
            "rows": "partners.country",
            "columns": "visits.source",
            "metrics": ["sessions"],
        },
    )
    [problem] = findings(page_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.columns")
    assert problem.value == "visits.source"
    assert "ledger or sales or site" in problem.suggestion
