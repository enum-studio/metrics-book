"""An entity page's header (docs/decisions/pages.md, The top of a page is short)."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = "pages/partners/[partner].yml"
HEADER: dict[str, Any] = {
    "status": "partners.country",
    "facts": [
        "partners.account_manager",
        {"dimension": "partners.country", "label": "Home"},
        {"metric": "number_of_partners", "label": "Partners"},
    ],
}


def write(root: Path, header: Any, path: str = ENTITY, **page: Any) -> None:
    document = {"page": "Partner", "header": header, "sections": [], **page}
    (root / path).parent.mkdir(parents=True, exist_ok=True)
    (root / path).write_text(yaml.safe_dump(document, sort_keys=False))


def findings(root: Path) -> list[Problem]:
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code != "pages.not_in_shell"
    ]


def compiled(root: Path, path: str = "partners/[partner]") -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return next(p for p in catalog["pages"] if p["path"] == path)


def second_dataset(root: Path, models: str) -> None:
    (root / "semantic/models/visits.aml").write_text(
        "Model visits { dimension visit_id { type: 'text' primary_key: true } "
        "dimension visit_kind { type: 'text' } }\n"
        f"Dataset visits_by_day {{ models: [{models}] "
        "metric number_of_visits { type: 'number' } }"
    )


def test_a_header_compiles_with_its_dataset_and_labels(page_project: Path) -> None:
    write(page_project, HEADER)
    assert findings(page_project) == []
    assert compiled(page_project)["header"] == {
        "dataset": "sales",
        "status": "partners.country",
        "facts": [
            {"dimension": "partners.account_manager", "label": "Account manager"},
            {"dimension": "partners.country", "label": "Home"},
            {
                "metric": "number_of_partners",
                "dataset": "sales",
                "label": "Partners",
                "follows_period": False,
            },
        ],
    }


def test_a_header_shows_a_picture_its_dataset_holds(page_project: Path) -> None:
    write(page_project, {"image": "partners.country"})
    assert findings(page_project) == []
    assert compiled(page_project)["header"] == {
        "dataset": "sales",
        "image": "partners.country",
        "facts": [],
    }
    # A block that fills the window leaves a slim bar, with no room for it.
    write(page_project, {"image": "partners.country"}, layout="fill")
    assert "image" not in compiled(page_project)["header"]


def test_a_page_without_a_header_compiles_as_it_did(page_project: Path) -> None:
    assert "header" not in compiled(page_project)


def test_a_tab_shows_the_header_of_its_page(page_project: Path) -> None:
    write(page_project, HEADER, subpages=["notes"])
    tab = "pages/partners/[partner]/notes.yml"
    (page_project / tab).parent.mkdir()
    (page_project / tab).write_text("page: Notes\nsections: []\n")
    assert findings(page_project) == []
    assert (
        compiled(page_project, "partners/[partner]/notes")["header"]
        == compiled(page_project)["header"]
    )
    write(page_project, HEADER, tab)
    (page_project / ENTITY).write_text(
        "page: Partner\nsubpages: [notes]\nsections: []\n"
    )
    [problem] = findings(page_project)
    assert (problem.code, problem.suggestion) == (
        "pages.header",
        "Move header to pages/partners/[partner].yml",
    )


def test_a_dated_header_keeps_the_period_above_an_all_date_table(
    page_project: Path,
) -> None:
    table = {"rows": "partners.partner", "dataset": "sales", "columns": ["country"]}
    filters = ["period", "compare"]
    body = {"filters": filters, "sections": [{"blocks": [{"table": table}]}]}
    write(page_project, HEADER, subpages=["notes"], **body)
    tab = page_project / "pages/partners/[partner]/notes.yml"
    tab.parent.mkdir()
    tab.write_text(yaml.safe_dump({"page": "Notes", **body}))
    assert compiled(page_project)["filters"] == []
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.joined_date\n"
    )
    for path in ("partners/[partner]", "partners/[partner]/notes"):
        page = compiled(page_project, path)
        assert page["filters"] == filters
        assert page["header"]["facts"][-1]["follows_period"] is True
        assert page["sections"][0]["blocks"][0]["table"]["dates"] == "all"


def test_a_guide_among_the_tabs_takes_no_header(page_project: Path) -> None:
    tab = "pages/partners/[partner]/notes.yml"
    write(page_project, HEADER, subpages=["notes"])
    (page_project / tab).parent.mkdir(parents=True, exist_ok=True)
    (page_project / tab).write_text("page: Notes\nkind: guide\nsections: []\n")
    assert "header" not in compiled(page_project, "partners/[partner]/notes")


def test_a_header_stands_on_an_entity_page(page_project: Path) -> None:
    write(page_project, HEADER, "pages/partners/overview.yml")
    [problem] = findings(page_project)
    assert (problem.code, problem.field) == ("pages.header", "header")


def test_a_guide_takes_no_header(page_project: Path) -> None:
    write(page_project, HEADER, kind="guide")
    assert ("pages.header", "Remove header, or remove kind: guide") in [
        (problem.code, problem.suggestion) for problem in findings(page_project)
    ]


@pytest.mark.parametrize(
    ("header", "code", "field", "suggestion"),
    [
        (
            {"status": "partners.countri"},
            "pages.unknown_dimension",
            "header.status",
            "partners.country",
        ),
        (
            {"image": "partners.countri"},
            "pages.unknown_dimension",
            "header.image",
            "partners.country",
        ),
        # Another dataset's picture.
        (
            {"status": "partners.country", "image": "visits.visit_kind"},
            "pages.header",
            "header",
            "Keep the dimensions of one dataset that holds partners.partner: sales",
        ),
        (
            {"facts": [{"dimension": "partners.managr"}]},
            "pages.unknown_dimension",
            "header.facts.0.dimension",
            "partners.account_manager",
        ),
        (
            {"facts": [{"metric": "number_of_partner"}]},
            "pages.unknown_metric",
            "header.facts.0.metric",
            "number_of_partners",
        ),
        # Its dataset does not hold the page's partner.
        (
            {"facts": [{"metric": "number_of_visits"}]},
            "pages.header",
            "header.facts.0.metric",
            "Use a metric of sales",
        ),
        # No one dataset holds the partner and the visit.
        (
            {"status": "partners.country", "facts": ["visits.visit_kind"]},
            "pages.header",
            "header",
            "Keep the dimensions of one dataset that holds partners.partner: sales",
        ),
        (
            {"dataset": "visits_by_day", "status": "partners.country"},
            "blocks.unknown_dataset",
            "header.dataset",
            "sales",
        ),
    ],
)
def test_a_header_names_what_its_dataset_answers(
    page_project: Path, header: Any, code: str, field: str, suggestion: str
) -> None:
    second_dataset(page_project, "visits")
    write(page_project, header)
    [problem] = findings(page_project)
    assert (problem.code, problem.field, problem.suggestion) == (
        code,
        field,
        suggestion,
    )


def test_a_header_of_several_datasets_names_one(page_project: Path) -> None:
    second_dataset(page_project, "visits, partners")
    write(page_project, {"status": "partners.country"})
    [problem] = findings(page_project)
    assert (problem.code, problem.field) == ("pages.header", "header.dataset")
    assert problem.suggestion == "Set dataset to sales or visits_by_day"
    write(page_project, {"status": "partners.country", "dataset": "visits_by_day"})
    assert findings(page_project) == []
    assert compiled(page_project)["header"]["dataset"] == "visits_by_day"
    # The dataset that names the entities answers the header too.
    label = {"statement": {"label": "partners.country", "dataset": "sales"}}
    write(page_project, {"status": "partners.country"}, sections=[{"blocks": [label]}])
    assert findings(page_project) == []
    assert compiled(page_project)["header"]["dataset"] == "sales"


@pytest.mark.parametrize(
    "header",
    [
        {},
        {"facts": []},
        {"facts": ["partners.country"] * 2},
        {"facts": [{"metric": f"metric_{n}"} for n in range(7)]},
        {"facts": ["country"]},
        {"facts": [{"dimension": "partners.country", "metric": "x"}]},
        {"facts": [{"dimension": "partners.country", "label": "x" * 25}]},
    ],
)
def test_the_schema_refuses_a_header_it_cannot_draw(
    page_project: Path, header: Any
) -> None:
    write(page_project, header)
    assert [p.field.split(".")[0] for p in findings(page_project)] == ["header"]


def test_check_counts_what_the_top_of_an_entity_page_reads(page_project: Path) -> None:
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.partner_id\n"
    )
    trend = {"trend": {"metrics": ["number_of_partners"]}}
    tab = page_project / "pages/partners/[partner]/notes.yml"
    tab.parent.mkdir()

    def counted(trends: int) -> list[Any]:
        blocks = [trend] * trends
        tab.write_text(
            yaml.safe_dump({"page": "Notes", "sections": [{"blocks": blocks}]})
        )
        return [
            p.value for p in findings(page_project) if p.code == "page.too_many_queries"
        ]

    # The entity's own facts and the header's metric: two more than its 39.
    write(page_project, HEADER, subpages=["notes"])
    assert counted(39) == [41]
    # Without a header only its name is read, where a block gives it one.
    labelled = {"statement": {"label": "partners.partner", "dataset": "sales"}}
    for blocks, count in (([], []), ([labelled], [41])):
        page = {"page": "Partner", "subpages": ["notes"]}
        (page_project / ENTITY).write_text(
            yaml.safe_dump({**page, "sections": [{"blocks": blocks}]})
        )
        assert counted(40) == count
