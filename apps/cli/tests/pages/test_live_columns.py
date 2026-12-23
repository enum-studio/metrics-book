"""A table's live columns, which an app's own server answers: mb check refuses
each wrong one with what would pass, and mb build writes them beside the
table's own columns."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

KEY = "partners.partner"
TABLE = "sections.0.blocks.0.table"
METRIC = "number_of_partners"


def live(column: str = "units", part: str = "purchasing.on_order") -> dict[str, str]:
    return {"from": part, "column": column}


@pytest.fixture
def project(page_project: Path) -> Path:
    columns = {
        "units": {"type": "integer", "label": "On order", "unit": "units"},
        "expected": {"type": "date", "label": "Expected"},
    }
    part = {
        "path": "/metrics-book/provides/on_order",
        "permission": "see_orders",
        "columns": columns,
    }
    app = {
        "label": "Purchasing",
        "owner": "supply@example.com",
        "contract": "trial-1",
        "origin": "https://purchasing.example.com",
        "permissions": {"see_orders": {"label": "See orders", "roles": ["viewer"]}},
        "screens": {
            "orders": {
                "label": "Orders",
                "path": "/orders",
                "permission": "see_orders",
            }
        },
        "provides": {
            "on_order": {**part, "by": KEY},
            "total": part,
            "by_country": {**part, "by": "partners.country"},
        },
    }
    (page_project / "apps").mkdir()
    (page_project / "apps/purchasing.yml").write_text(yaml.safe_dump(app))
    return page_project


def table(*columns: object, **more: Any) -> dict[str, Any]:
    return {"table": {"rows": KEY, "columns": list(columns), **more}}


def write_page(root: Path, block: dict[str, Any], **more: Any) -> None:
    (root / "pages/sales").mkdir(exist_ok=True)
    (root / "pages/sales/overview.yml").write_text(
        yaml.safe_dump(
            {"page": "Sales overview", "sections": [{"blocks": [block]}], **more}
        )
    )


def findings(root: Path, block: dict[str, Any], **more: Any) -> list[Problem]:
    write_page(root, block, **more)
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code != "blocks.unused_script"
    ]


def compiled_table(root: Path) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    return dict(page["sections"][0]["blocks"][0]["table"])


def test_the_build_writes_live_columns_beside_the_tables_own(project: Path) -> None:
    block = table(METRIC, live(), live("expected"), sort=METRIC)
    assert findings(project, block) == []
    built = compiled_table(project)
    assert [column["metric"] for column in built["columns"]] == [METRIC]
    assert built["live"] == [live(), live("expected")]
    assert built["sort"] == METRIC


def test_a_table_without_them_gets_no_live_key(project: Path) -> None:
    assert findings(project, table(METRIC)) == []
    assert "live" not in compiled_table(project)


@pytest.mark.parametrize(
    ("block", "code", "field", "value", "suggestion"),
    [
        (
            table(METRIC, live(part="purchasng.on_order")),
            codes.APPS_UNKNOWN_APP,
            f"{TABLE}.columns.1.from",
            "purchasng",
            "purchasing",
        ),
        (
            table(METRIC, live(part="purchasing.on_oder")),
            codes.APPS_UNKNOWN_PART,
            f"{TABLE}.columns.1.from",
            "on_oder",
            "on_order",
        ),
        (
            table(METRIC, live("unit")),
            codes.APPS_UNKNOWN_COLUMN,
            f"{TABLE}.columns.1.column",
            "unit",
            "units",
        ),
        (
            table(METRIC, live(part="purchasing.total")),
            codes.APPS_PROVIDES_KEY,
            f"{TABLE}.columns.1.from",
            "purchasing.total",
            f"by: {KEY}",
        ),
        (
            table(METRIC, live(part="purchasing.by_country")),
            codes.APPS_PROVIDES_KEY,
            f"{TABLE}.columns.1.from",
            "purchasing.by_country",
            "rows: partners.country",
        ),
        (
            table(live(), METRIC),
            codes.APPS_LIVE_ORDER,
            f"{TABLE}.columns.0",
            "purchasing.on_order",
            "above it",
        ),
        (
            table(METRIC, live(), live()),
            codes.APPS_LIVE_REPEATED,
            f"{TABLE}.columns.2",
            "purchasing.on_order.units",
            "Remove the second units",
        ),
        *(
            (
                table(METRIC, live(), sort=name),
                codes.APPS_LIVE_SORT,
                f"{TABLE}.sort",
                name,
                "feed",
            )
            for name in ("units", "on_order.units", "purchasing.on_order")
        ),
        (
            table({"dimension": "partners.country"}, live()),
            codes.APPS_LIVE_NO_METRIC,
            f"{TABLE}.columns",
            KEY,
            "Add a metric",
        ),
    ],
)
def test_a_wrong_live_column_is_refused_once_with_what_would_pass(
    project: Path,
    block: dict[str, Any],
    code: str,
    field: str,
    value: str,
    suggestion: str,
) -> None:
    [found] = findings(project, block)
    assert (found.code, found.field, found.value) == (code, field, value)
    assert suggestion in str(found.suggestion)
    assert found.rule
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(project)
    assert code in [each.code for each in refused.value.refusals]


@pytest.mark.parametrize(
    ("more", "field", "value"),
    [
        ({"draw": "comparison"}, f"{TABLE}.draw", "draw"),
        (
            {"rows": ["partners.partner", "partners.country"]},
            f"{TABLE}.rows",
            "rows",
        ),
    ],
)
def test_a_drawn_or_split_table_takes_none_yet(
    project: Path, more: dict[str, Any], field: str, value: str
) -> None:
    (project / "blocks").mkdir(exist_ok=True)
    (project / "blocks/comparison.js").write_text("document.body.append('x');\n")
    found = findings(project, table(METRIC, live(), **more))
    assert [
        (each.field, each.value)
        for each in found
        if each.code == codes.APPS_LIVE_NOT_SERVED
    ] == [(field, value)]


@pytest.mark.parametrize(
    ("block", "field"),
    [
        (
            {"kpi_tiles": {"metrics": [live()]}},
            "sections.0.blocks.0.kpi_tiles.metrics.0.from",
        ),
        (
            {"trend": {"metrics": [METRIC, live()]}},
            "sections.0.blocks.0.trend.metrics.1.from",
        ),
    ],
)
def test_from_outside_a_tables_columns_is_not_served_yet(
    project: Path, block: dict[str, Any], field: str
) -> None:
    [found] = findings(project, block)
    assert (found.code, found.field) == (codes.APPS_LIVE_NOT_SERVED, field)
    assert "not served yet" in str(found.rule)


def test_from_in_the_header_is_not_served_yet(project: Path) -> None:
    write_page(project, table(METRIC))
    (project / "pages/partners/[partner].yml").write_text(
        yaml.safe_dump(
            {"page": "Partner", "header": {"facts": [live()]}, "sections": []}
        )
    )
    [found] = check_pages(project / "semantic", read_repo(project / "semantic"))
    assert (found.code, found.field) == (
        codes.APPS_LIVE_NOT_SERVED,
        "header.facts.0.from",
    )
