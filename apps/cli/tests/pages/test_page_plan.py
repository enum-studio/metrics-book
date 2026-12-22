import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_plan import MetricRef, blocks_to_move, plan_page
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages

CASES = json.loads(
    (
        Path(__file__).parents[4] / "apps/api/src/services/page-plan-cases.json"
    ).read_text()
)


@pytest.mark.parametrize("page", CASES["cases"], ids=lambda page: page["name"])
def test_counts_a_page_as_the_api_read_plans_it(page: dict[str, Any]) -> None:
    """apps/api/src/services/page-plan.test.ts plans these same pages."""
    models = {model for each in CASES["datasets"].values() for model in each}

    def ref(value: object) -> MetricRef | None:
        if not isinstance(value, dict):
            return None
        return MetricRef(value["dataset"], value["metric"])

    planned = plan_page(
        page["sections"],
        ref=ref,
        date=lambda metric: CASES["dates"].get(f"{metric.dataset}.{metric.metric}"),
        table_planned=lambda inputs: inputs["rows"].split(".")[0] in models,
        compare={True: "prior_year", False: "none"}.get(
            page["compare"], page["compare"]
        ),
        entity=page["entity"],
        header=None
        if "header" not in page
        else [fact for fact in page["header"]["facts"] if "metric" in fact],
        image="image" in page.get("header", {}),
        ruled=page.get("ruled", ()),
        period=page.get("period", "month_to_date"),
    )
    assert len(planned) == page["queries"]
    assert blocks_to_move(planned) == page.get("move", [])


def test_check_refuses_a_page_over_the_read_bound(page_project: Path) -> None:
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.partner_id\n"
    )
    trends = [{"trend": {"metrics": ["number_of_partners"]}} for _ in range(41)]
    path = page_project / "pages/partners/overview.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": trends[:40]}, {"blocks": trends[40:]}],
            },
            sort_keys=False,
        )
    )
    semantic = page_project / "semantic"
    problems = [
        p
        for p in check_pages(semantic, read_repo(semantic))
        if p.code == "page.too_many_queries"
    ]
    assert len(problems) == 1
    assert problems[0].value == 41
    assert problems[0].field.endswith("sections")
    assert problems[0].suggestion == (
        "Move these blocks to a sub page: sections.1.blocks.0 (trend)"
    )
    path.write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": trends[:40]}],
            },
            sort_keys=False,
        )
    )
    assert not [
        p
        for p in check_pages(semantic, read_repo(semantic))
        if p.code == "page.too_many_queries"
    ]


@pytest.mark.parametrize(
    "text",
    [
        "defaults:\n  periods: []\n",
        # A usable date beside the refused section: were the schema not
        # checked, the date would plan 21 queries and trip the bound below.
        "datasets:\n  sales:\n    date: partners.partner_id\n"
        "defaults:\n  periods: []\n",
    ],
    ids=["empty periods", "date beside empty periods"],
)
def test_check_survives_a_metric_values_file_the_schema_refuses(
    page_project: Path, text: str
) -> None:
    """The metric_values check reports the file; the page check counts as if
    it gave no dates instead of raising."""
    (page_project / "semantic/metric_values.yml").write_text(text)
    trends = [{"trend": {"metrics": ["number_of_partners"]}} for _ in range(41)]
    (page_project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": trends[:40]}, {"blocks": trends[40:]}],
            },
            sort_keys=False,
        )
    )
    semantic = page_project / "semantic"
    problems = check_pages(semantic, read_repo(semantic))
    assert isinstance(problems, list)
    # No dates, so no trend plans a query: the page is within the bound.
    assert not [p for p in problems if p.code == "page.too_many_queries"]


@pytest.mark.parametrize(
    ("compare", "period", "queries"),
    [
        ("prior_year", "month_to_date", None),
        ("prior_period", "month_to_date", 42),
        ("prior_year", "last_year", None),
    ],
)
def test_check_counts_sparklines_by_the_shell_default_comparison(
    page_project: Path, compare: str, period: str, queries: int | None
) -> None:
    """A sparkline's previous sparkline merges into it a year back, and is a
    second query a period back."""
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.partner_id\n"
    )
    shell_path = page_project / "shell.yml"
    shell = yaml.safe_load(shell_path.read_text())
    for entry in shell["filters"]:
        if entry.get("kind") == "compare":
            entry["default"] = compare
        if entry.get("kind") == "period":
            entry["default"] = period
    shell_path.write_text(yaml.safe_dump(shell))
    tile = {"kpi_tiles": {"metrics": ["number_of_partners"], "sparkline": True}}
    (page_project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period", "compare"],
                "sections": [{"blocks": [tile] * 20}],
            },
            sort_keys=False,
        )
    )
    semantic = page_project / "semantic"
    problems = [
        p
        for p in check_pages(semantic, read_repo(semantic))
        if p.code == "page.too_many_queries"
    ]
    assert [p.value for p in problems] == ([] if queries is None else [queries])


ROW_RULE = (
    "permission countries { field: r(partners.country) "
    "operator: 'matches_user_attribute' value: 'countries' } "
)


@pytest.mark.parametrize(
    ("trends", "ruled", "severity", "queries"),
    [
        (31, False, None, None),
        (32, False, "warning", 32),
        (40, False, "warning", 40),
        (15, True, None, None),
        (16, True, "warning", 32),
        (21, True, "error", 42),
    ],
)
def test_check_counts_row_rules_and_warns_near_the_bound(
    page_project: Path,
    trends: int,
    ruled: bool,
    severity: str | None,
    queries: int | None,
) -> None:
    """Row rules keep a trend and its comparison in two queries, and the check
    reads them from the dataset's own file."""
    semantic = page_project / "semantic"
    (semantic / "metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.partner_id\n"
    )
    if ruled:
        models = semantic / "models/partners.aml"
        text = models.read_text()
        models.write_text(
            text.replace("models: [partners] ", f"models: [partners] {ROW_RULE}")
        )
    (page_project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [
                    {"blocks": [{"trend": {"metrics": ["number_of_partners"]}}]}
                    for _ in range(trends)
                ],
            },
            sort_keys=False,
        )
    )
    problems = [
        p
        for p in check_pages(semantic, read_repo(semantic))
        if p.code.startswith("page.")
    ]
    assert [(p.severity, p.value) for p in problems] == (
        [] if severity is None else [(severity, queries)]
    )
    if severity == "warning":
        assert problems[0].code == "page.many_queries"
        assert "mb pages plan 'partners/overview'" in problems[0].suggestion
