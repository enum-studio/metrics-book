import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "semantic/models/stock.aml").write_text(
        "Model inventory { dimension day { type: 'date' } "
        "dimension channel { type: 'text' } }\n"
        "Dataset stock { models: [inventory] "
        "metric closing_stock { type: 'number' } "
        "@tag('rollup:sum') metric units_sold { type: 'number' } "
        "metric units_donated { type: 'number' } }"
    )
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  stock:\n    date: inventory.day\n"
        "    breakdowns: {channel: inventory.channel}\n"
        "metrics:\n  stock.units_sold:\n    breakdowns: [channel]\n"
    )
    return page_project


def write(root: Path, **inputs: Any) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Inventory",
                "sections": [{"blocks": [{"waterfall": inputs}]}],
            }
        )
    )


def test_catalog_resolves_balances_steps_and_term_filters(project: Path) -> None:
    write(
        project,
        count="stock.closing_stock",
        start="closing_stock",
        steps=[
            "units_sold",
            {
                "label": "Other shipments",
                "sign": -1,
                "better": "down",
                "sum": [
                    {"metric": "units_sold", "where": {"channel": "shop"}},
                    "units_donated",
                ],
            },
        ],
        completed_days=True,
        empty_start="zero",
    )
    catalog = json.loads(page_catalog_json(project))
    page = next(
        page for page in catalog["pages"] if page["path"] == "partners/overview"
    )
    block = page["sections"][0]["blocks"][0]["waterfall"]
    assert (
        block["count"]
        == block["start"]
        == {"dataset": "stock", "metric": "closing_stock"}
    )
    sold = {"dataset": "stock", "metric": "units_sold"}
    assert block["steps"] == [
        {"terms": [sold]},
        {
            "terms": [
                {
                    **sold,
                    "where": [
                        {
                            "field": "inventory.channel",
                            "label": "Channel",
                            "values": ["shop"],
                        }
                    ],
                },
                {"dataset": "stock", "metric": "units_donated"},
            ],
            "label": "Other shipments",
            "sign": -1,
            "better": "down",
        },
    ]
    assert block["completed_days"] and block["empty_start"] == "zero"


@pytest.mark.parametrize(
    ("inputs", "code"),
    [
        ({"count": "units_sold"}, "pages.waterfall_balance"),
        (
            {"steps": [{"metric": "units_sold", "label": "Opening balance"}]},
            "pages.figure_label",
        ),
        ({"rest": "Closing balance"}, "pages.figure_label"),
        ({"steps": [{"sum": ["units_sold", "units_donated"]}]}, "pages.figure_label"),
        (
            {"steps": [{"label": "Lost", "sum": ["units_sold", "stock.units_sold"]}]},
            "pages.figure_repeated",
        ),
        ({"start": "units_sold"}, "pages.waterfall_balance"),
        ({"count": "number_of_partners"}, "pages.waterfall_date"),
        ({"steps": ["unknown"]}, "pages.unknown_metric"),
        ({"steps": ["units_sold", "stock.units_sold"]}, "pages.figure_repeated"),
        (
            {"steps": [{"metric": "units_sold", "where": {"channel": "shop"}}]},
            "pages.figure_label",
        ),
        (
            {
                "steps": [
                    {
                        "metric": "units_sold",
                        "where": {"missing": "x"},
                        "label": "Retail",
                    }
                ]
            },
            "pages.breakdown_not_offered",
        ),
        (
            {
                "steps": [
                    "units_sold",
                    {"metric": "units_donated", "label": "Units sold"},
                ]
            },
            "pages.figure_label",
        ),
    ],
)
def test_invalid_waterfall_refused_at_check_and_catalog(
    project: Path, inputs: dict[str, Any], code: str
) -> None:
    write(project, **({"count": "closing_stock", "steps": ["units_sold"]} | inputs))
    semantic = project / "semantic"
    assert code in [p.code for p in check_pages(semantic, read_repo(semantic))]
    with pytest.raises(RefusalError) as error:
        page_catalog_json(project)
    assert code in [r.code for r in error.value.refusals]


@pytest.mark.parametrize(
    "invalid",
    [
        {"steps": []},
        {"steps": ["units_sold"] * 9},
        {"steps": [{"sum": ["units_sold"]}]},
        {"steps": [{"label": "Lost", "sum": ["units_sold"] * 5}]},
        {"steps": [{"metric": "units_sold", "sum": ["units_sold", "units_donated"]}]},
        {"steps": [{"metric": "units_sold", "sign": 0}]},
        {"steps": [{"metric": "units_sold", "better": "positive"}]},
        {
            "steps": [
                {"sum": ["units_sold", "units_donated"], "where": {"channel": "shop"}}
            ]
        },
        {"empty_start": "skip"},
        {"scale": "linear"},
    ],
)
def test_schema_bounds_and_step_alternatives(
    project: Path, invalid: dict[str, Any]
) -> None:
    from metrics_book.project import ProjectError
    from metrics_book.project.pages import load_pages

    write(project, **({"count": "closing_stock", "steps": ["units_sold"]} | invalid))
    with pytest.raises(ProjectError):
        load_pages(project)


def test_waterfall_scalars_merge_across_steps_periods_and_other_blocks() -> None:
    from metrics_book.page_plan import MetricRef, plan_page

    def resolve(value: object) -> MetricRef | None:
        if isinstance(value, dict):
            value = value["metric"]
        if not isinstance(value, str):
            return None
        return MetricRef("warehouse" if value == "units_received" else "shop", value)

    page = [
        {
            "blocks": [
                {"kpi_tiles": {"metrics": ["units_sold"]}},
                {
                    "waterfall": {
                        "count": "closing_stock",
                        "start": "opening_stock",
                        "steps": [
                            {
                                "metric": "units_sold",
                                "where": {"channel": "retail"},
                                "label": "Retail",
                            },
                            {
                                "sum": ["units_received", "units_donated"],
                                "label": "Other",
                            },
                        ],
                    }
                },
            ]
        }
    ]
    planned = plan_page(
        page,
        ref=resolve,
        date=lambda ref: "inventory.day",
        table_planned=lambda _: False,
        compare="prior_year",
        period="last_month",
        entity=False,
    )
    assert [query.blocks for query in planned] == [("0.0", "0.1"), ("0.1",)]
