"""A figure limited by where: one metric and the values it keeps of a field."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ORDERS = "number_of_orders"
FIELDS = {
    "country": "fct_orders.country",
    "is_gift": "fct_orders.is_gift",
    "shelf": "fct_orders.shelf",
    "month": "fct_orders.order_month",
}
VALUES = {
    "value_order": {"fct_orders.country": ["DK", "SE"]},
    "datasets": {"shop": {"date": "fct_orders.order_month", "breakdowns": FIELDS}},
    "metrics": {f"shop.{ORDERS}": {"breakdowns": list(FIELDS)}},
}
TABLE = {"rows": "fct_orders.order_id", "dataset": "shop"}


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "semantic/models/shop.aml").write_text(
        "Model fct_orders { "
        "dimension order_id { type: 'text' primary_key: true } "
        "dimension country { label: 'Delivery country' type: 'text' } "
        "dimension is_gift { type: 'truefalse' } "
        "dimension shelf { type: 'number' } "
        "dimension order_month { type: 'date' } }\n"
        "Dataset shop { models: [fct_orders] "
        f"metric {ORDERS} {{ label: 'Orders' type: 'number' "
        "description: '**Short name:** Buys' } "
        "metric number_of_returns { type: 'number' } }\n"
    )
    (page_project / "semantic/metric_values.yml").write_text(yaml.safe_dump(VALUES))
    return page_project


def write(root: Path, block: dict[str, Any]) -> None:
    (root / "pages/sales").mkdir(exist_ok=True)
    (root / "pages/sales/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Sales overview",
                "filters": ["period"],
                "sections": [{"blocks": [block]}],
            }
        )
    )


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def limited(where: Any, label: str | None = "Danish orders") -> dict[str, Any]:
    entry = {"metric": ORDERS, "where": where}
    return entry if label is None else {**entry, "label": label}


def problem(root: Path, block: dict[str, Any]) -> Problem:
    write(root, block)
    [found] = findings(root)
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(root)
    assert [each.code for each in refused.value.refusals] == [found.code]
    return found


def block_in_catalog(root: Path, block: dict[str, Any]) -> dict[str, Any]:
    write(root, block)
    assert findings(root) == []
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    return dict(page["sections"][0]["blocks"][0])


def test_the_catalog_takes_a_figures_field_and_label_from_the_project(
    project: Path,
) -> None:
    entry = {
        **limited({"country": ["DK", "SE"], "is_gift": True}, "Nordic gifts"),
        "breakdown": "shelf",
    }
    tiles = block_in_catalog(project, {"kpi_tiles": {"metrics": [ORDERS, entry]}})
    figure = {
        "metric": ORDERS,
        "dataset": "shop",
        "label": "Nordic gifts",
        "where": [
            {
                "field": "fct_orders.country",
                "label": "Delivery country",
                "values": ["DK", "SE"],
            },
            {"field": "fct_orders.is_gift", "label": "Is gift", "values": [True]},
        ],
    }
    assert tiles["kpi_tiles"]["metrics"] == [
        {"metric": ORDERS, "dataset": "shop"},
        {**figure, "breakdown": {"by": "fct_orders.shelf", "order": []}},
    ]
    catalog = json.loads(page_catalog_json(project))
    assert catalog["figure_name_metrics"]["sales/overview"] == [f"shop.{ORDERS}"]
    del entry["breakdown"]
    trend = block_in_catalog(project, {"trend": {"metrics": [entry]}})
    assert trend["trend"]["metrics"] == [figure]
    table = block_in_catalog(
        project,
        {
            "table": {
                **TABLE,
                "columns": [ORDERS, {**entry, "bar": True}],
                "sort": "Nordic gifts",
            }
        },
    )
    assert table["table"]["columns"] == [
        {"metric": ORDERS, "dataset": "shop", "follows_period": True},
        {**figure, "bar": True, "follows_period": True},
    ]


def test_a_label_without_a_where_renames_a_tile_and_a_line(project: Path) -> None:
    entry = {"metric": ORDERS, "label": "Orders so far"}
    for block in ("kpi_tiles", "trend"):
        shown = block_in_catalog(project, {block: {"metrics": [entry]}})
        assert shown[block]["metrics"] == [{**entry, "dataset": "shop"}]


@pytest.mark.parametrize(
    ("where", "code", "value", "suggestion"),
    [
        (
            {"channel": "web"},
            "pages.breakdown_not_offered",
            f"{ORDERS} where channel",
            "Use one of country, is_gift, month, shelf; or add channel under",
        ),
        ({"month": "2026-01"}, "pages.where_value", "month", "Use the page's period"),
        ({"country": True}, "pages.where_value", True, "Write the text"),
        ({"country": "D\u202eK"}, "pages.where_value", "D\u202eK", "Write the text"),
        ({"country": "D\u2028K"}, "pages.where_value", "D\u2028K", "Write the text"),
        ({"shelf": "3"}, "pages.where_value", "3", "Write a number"),
        ({"shelf": [3, -7]}, "pages.where_value", -7, "Keep -7 alone"),
        ({"shelf": True}, "pages.where_value", True, "Write a number"),
        ({"shelf": float("nan")}, "pages.where_value", None, "Write a number"),
        ({"is_gift": "true"}, "pages.where_value", "true", "Write true or false"),
        ({"is_gift": 1}, "pages.where_value", 1, "Write true or false"),
        (
            {"is_gift": [True, False]},
            "pages.where_value",
            "true, false",
            "Keep true or false",
        ),
    ],
)
def test_a_where_the_metric_cannot_take_is_refused(
    project: Path, where: Any, code: str, value: object, suggestion: str
) -> None:
    found = problem(project, {"trend": {"metrics": [limited(where)]}})
    assert found.code == code
    assert value is None or found.value == value
    assert found.suggestion.startswith(suggestion)


@pytest.mark.parametrize(
    "where",
    [
        {},
        {"country": []},
        {"country": ["DK", "DK"]},
        {"country": [f"c{n}" for n in range(21)]},
        {"country": None},
        {"country": ""},
        {"country": {"is": "DK"}},
        {"fct_orders.country": "DK"},
        {"country": "DK", "is_gift": True, "shelf": 1, "month": "x"},
    ],
)
def test_a_where_of_the_wrong_shape_is_refused(project: Path, where: Any) -> None:
    write(project, {"kpi_tiles": {"metrics": [limited(where)]}})
    [found] = findings(project)
    assert "a list of 1 to 20 different ones" in found.what


def test_a_value_outside_value_order_is_allowed(project: Path) -> None:
    # value_order lists some of a field's values; the others follow A to Z.
    write(project, {"kpi_tiles": {"metrics": [limited({"country": "NO"})]}})
    assert findings(project) == []


@pytest.mark.parametrize("label", [None, "Orders", "number_of_orders", "buys"])
def test_a_limited_figure_never_reads_as_the_whole_metric(
    project: Path, label: str | None
) -> None:
    entry = limited({"country": "DK"}, label)
    for block in (
        {"kpi_tiles": {"metrics": [entry]}},
        {"trend": {"metrics": [entry]}},
        {"table": {**TABLE, "columns": [entry]}},
    ):
        found = problem(project, block)
        assert found.code == "pages.figure_label"
        assert found.suggestion.endswith("Number of orders: DK")


def test_two_figures_never_share_a_label(project: Path) -> None:
    first, second = limited({"country": "DK"}), limited({"country": "SE"})
    for block in ("kpi_tiles", "trend"):
        assert problem(project, {block: {"metrics": [first, second]}}).code == (
            "pages.figure_label"
        )
    renamed = {"metric": "number_of_returns", "label": "danish orders"}
    for columns in ([first, second], [renamed, first], [first, renamed]):
        table = {"table": {**TABLE, "columns": columns}}
        assert problem(project, table).code == "pages.figure_label"


def test_a_tile_never_unfolds_by_the_field_it_is_limited_by(project: Path) -> None:
    entry = limited({"country": "DK"})
    for tiles in (
        {"metrics": [{**entry, "breakdown": "country"}]},
        {"breakdown": "country", "metrics": [entry]},
    ):
        found = problem(project, {"kpi_tiles": tiles})
        assert found.code == "pages.where_is_breakdown"
        assert found.suggestion.startswith("Set breakdown: none on this tile")
    write(
        project,
        {
            "kpi_tiles": {
                "breakdown": "country",
                "metrics": [ORDERS, {**entry, "breakdown": "none"}],
            }
        },
    )
    assert findings(project) == []


def test_a_table_takes_the_same_figure_once(project: Path) -> None:
    columns = [
        limited({"country": ["DK", "SE"], "is_gift": True}, "Nordic gifts"),
        limited({"is_gift": [True], "country": ["SE", "DK"]}, "Gifts to the north"),
    ]
    found = problem(project, {"table": {**TABLE, "columns": columns}})
    assert found.code == "pages.figure_repeated"
    assert found.value == "Gifts to the north"
    numbers = [limited({"shelf": 3}, "Third"), limited({"shelf": 3.0}, "Shelf three")]
    found = problem(project, {"table": {**TABLE, "columns": numbers}})
    assert found.code == "pages.figure_repeated"


def test_a_table_sorts_by_a_limited_columns_label(project: Path) -> None:
    table = {**TABLE, "columns": [limited({"country": "DK"})], "sort": ORDERS}
    write(project, {"table": table})
    [found] = findings(project)
    assert (found.code, found.suggestion) == ("pages.table_sort", "Danish orders")
    # Beside the whole metric, its name is the whole metric's.
    write(project, {"table": {**table, "columns": [*table["columns"], ORDERS]}})
    assert findings(project) == []


def test_other_blocks_take_no_where(project: Path) -> None:
    for block in (
        {"map": {**TABLE, "metrics": [limited({"country": "DK"})]}},
        {
            "pivot": {
                "rows": "fct_orders.country",
                "columns": "fct_orders.is_gift",
                "metrics": [limited({"shelf": 1})],
            }
        },
        {"notice": {**limited({"country": "DK"}), "text": "{value} orders"}},
    ):
        write(project, block)
        assert findings(project)
