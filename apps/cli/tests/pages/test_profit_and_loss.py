"""The profit_and_loss block: mb check's refusals, its proof against
metric_tree.yml, the page catalog's lines and the planned query count."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.page_catalog import page_catalog_json
from metrics_book.page_plan import MetricRef, plan_page
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

# gross_profit = net_sales - cogs; contribution = gross_profit + shipping -
# fulfilment, and fulfilment = order_costs + return_costs.
TREE = """roots: [contribution]
edges:
  - parent: contribution
    operator: sum
    children:
      - { metric: gross_profit }
      - { metric: shipping }
      - { metric: fulfilment, sign: -1 }
  - parent: gross_profit
    operator: sum
    children: [{ metric: net_sales }, { metric: cogs, sign: -1 }]
  - parent: fulfilment
    operator: sum
    children: [{ metric: order_costs }, { metric: return_costs }]
"""


@pytest.fixture
def statement_project(page_project: Path) -> Path:
    metrics = " ".join(
        f"metric {name} {{ type: 'number' }}"
        for name in (
            "net_sales",
            "cogs",
            "gross_profit",
            "shipping",
            "fulfilment",
            "order_costs",
            "return_costs",
            "contribution",
            "margin",
        )
    )
    (page_project / "semantic/models/profit.aml").write_text(
        "Model orders { dimension order_id { type: 'text' primary_key: true } }\n"
        f"Dataset profit {{ models: [orders] {metrics} }}\n"
        "Dataset marketing { models: [orders] "
        "metric marketing_spend { type: 'number' } }\n"
    )
    tree = page_project / "semantic/metric_tree/profit/metric_tree.yml"
    tree.parent.mkdir(parents=True)
    tree.write_text(TREE)
    return page_project


def write_statement(root: Path, statement: dict[str, Any]) -> None:
    document = {
        "page": "Profit",
        "filters": ["period"],
        "sections": [{"blocks": [{"profit_and_loss": statement}]}],
    }
    (root / "pages/partners/overview.yml").write_text(yaml.safe_dump(document))


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


GOOD: list[Any] = [
    {"metric": "net_sales", "base": True},
    {"metric": "cogs", "sign": -1},
    {"metric": "gross_profit", "total": True},
    "shipping",
    {
        "metric": "fulfilment",
        "sign": -1,
        "lines": ["order_costs", {"metric": "return_costs", "label": "Returns"}],
    },
    {"metric": "contribution", "total": True},
]


def test_a_statement_that_adds_up_passes_and_the_catalog_resolves_every_line(
    statement_project: Path,
) -> None:
    write_statement(statement_project, {"lines": GOOD})
    assert findings(statement_project) == []
    catalog = json.loads(page_catalog_json(statement_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    lines = page["sections"][0]["blocks"][0]["profit_and_loss"]["lines"]
    assert lines[3] == {"metric": {"metric": "shipping", "dataset": "profit"}}
    assert lines[4]["lines"] == [
        {"metric": {"metric": "order_costs", "dataset": "profit"}},
        {
            "metric": {"metric": "return_costs", "dataset": "profit"},
            "label": "Returns",
        },
    ]


def test_a_total_proves_through_the_tree_however_the_lines_above_are_grouped(
    statement_project: Path,
) -> None:
    """No gross profit subtotal, and a labelled group in place of the
    fulfilment metric: the lines still reach the same terms."""
    write_statement(
        statement_project,
        {
            "lines": [
                "net_sales",
                {"metric": "cogs", "sign": -1},
                "shipping",
                {
                    "label": "Fulfilment",
                    "sign": -1,
                    "lines": ["order_costs", "return_costs"],
                },
                {"metric": "contribution", "total": True},
            ]
        },
    )
    assert findings(statement_project) == []


def test_rates_and_section_bands_add_to_nothing(statement_project: Path) -> None:
    """A rate after a total and a band before a part leave the proof as it was."""
    write_statement(
        statement_project,
        {
            "lines": [
                {"section": "Sales"},
                *GOOD[:3],
                {"metric": "margin", "ratio": True},
                {"section": ""},
                *GOOD[3:],
            ]
        },
    )
    assert findings(statement_project) == []
    catalog = json.loads(page_catalog_json(statement_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    lines = page["sections"][0]["blocks"][0]["profit_and_loss"]["lines"]
    assert lines[0] == {"section": "Sales"}
    assert lines[4] == {
        "metric": {"metric": "margin", "dataset": "profit"},
        "ratio": True,
    }


@pytest.mark.parametrize(
    "line",
    [
        # A rate is never a total, the base, signed or a group.
        {"metric": "margin", "ratio": True, "total": True},
        {"metric": "margin", "ratio": True, "sign": -1},
        # A band takes no other key.
        {"section": "Costs", "label": "Costs"},
        # Rates and bands stand only at the top level.
        {"label": "Costs", "lines": [{"metric": "margin", "ratio": True}]},
        {"label": "Costs", "lines": [{"section": "Inner"}]},
    ],
)
def test_the_schema_keeps_rates_and_bands_plain(
    statement_project: Path, line: dict[str, Any]
) -> None:
    write_statement(statement_project, {"lines": [*GOOD, line]})
    assert any(
        p.field.startswith("sections.0.blocks.0.profit_and_loss.lines.6")
        for p in findings(statement_project)
    )


@pytest.mark.parametrize(
    ("lines", "field", "suggestion"),
    [
        # Shipping left out: the total no longer adds up.
        (
            [*GOOD[:3], GOOD[4], GOOD[5]],
            "sections.0.blocks.0.profit_and_loss.lines.4.metric",
            "gross_profit, shipping, -fulfilment",
        ),
        # Costs added instead of taken off.
        (
            [GOOD[0], "cogs", *GOOD[2:]],
            "sections.0.blocks.0.profit_and_loss.lines.2.metric",
            "net_sales, -cogs",
        ),
        # A group whose lines are not its metric's.
        (
            [
                *GOOD[:4],
                {"metric": "fulfilment", "sign": -1, "lines": ["order_costs"]},
                GOOD[5],
            ],
            "sections.0.blocks.0.profit_and_loss.lines.4.lines",
            "order_costs, return_costs",
        ),
    ],
)
def test_a_statement_that_does_not_add_up_is_refused_with_the_tree_sum(
    statement_project: Path, lines: list[Any], field: str, suggestion: str
) -> None:
    write_statement(statement_project, {"lines": lines})
    found = [
        p for p in findings(statement_project) if p.code.startswith("pages.statement")
    ]
    assert [(p.code, p.field) for p in found] == [
        (codes.PAGES_STATEMENT_DOES_NOT_ADD_UP, field)
    ]
    assert suggestion in found[0].suggestion


def test_a_statement_refuses_unknown_repeated_and_second_base_lines(
    statement_project: Path,
) -> None:
    write_statement(
        statement_project,
        {
            "lines": [
                {"metric": "net_sales", "base": True},
                {"metric": "net_sale", "base": True},
                "net_sales",
            ]
        },
    )
    assert sorted(
        (p.code, p.field)
        for p in findings(statement_project)
        if p.code.startswith("pages.")
    ) == [
        (
            codes.PAGES_STATEMENT_BASE,
            "sections.0.blocks.0.profit_and_loss.lines.1.base",
        ),
        (
            codes.PAGES_STATEMENT_REPEATED_LINE,
            "sections.0.blocks.0.profit_and_loss.lines.2",
        ),
        (
            codes.PAGES_UNKNOWN_METRIC,
            "sections.0.blocks.0.profit_and_loss.lines.1.metric",
        ),
    ]


def test_the_plan_counts_one_columns_query_per_dataset_and_merges_totals() -> None:
    datasets = {"net_sales": "profit", "cogs": "profit", "marketing_spend": "marketing"}
    sections = [
        {
            "blocks": [
                {
                    "profit_and_loss": {
                        "lines": [
                            "net_sales",
                            {"label": "Costs", "lines": ["cogs", "marketing_spend"]},
                        ]
                    }
                }
            ]
        }
    ]
    planned = plan_page(
        sections,
        ref=lambda value: (
            MetricRef(datasets[value], value) if isinstance(value, str) else None
        ),
        date=lambda _: "orders.order_date",
        table_planned=lambda _: False,
        compare="prior_period",
        period="month_to_date",
        entity=False,
    )
    # Two columns queries and two merged total queries, one per dataset.
    assert len(planned) == 4
