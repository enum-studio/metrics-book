"""A table's live columns and a tile's live figure, which an app's own server
answers: mb check refuses each wrong one with what would pass, and mb build
writes them beside the block's own columns or metrics."""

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


def script(root: Path) -> None:
    (root / "blocks").mkdir(exist_ok=True)
    (root / "blocks/comparison.js").write_text("document.body.append('x');\n")


def test_a_drawn_table_takes_them_as_any_table(project: Path) -> None:
    script(project)
    block = table(METRIC, live(), draw="comparison")
    assert findings(project, block) == []
    built = compiled_table(project)
    assert built["draw"] == "comparison"
    assert [column["metric"] for column in built["columns"]] == [METRIC]
    assert built["live"] == [live()]


def test_a_split_table_takes_none_yet(project: Path) -> None:
    rows = ["partners.partner", "partners.country"]
    found = findings(project, table(METRIC, live(), rows=rows))
    assert [
        (each.field, each.value)
        for each in found
        if each.code == codes.APPS_LIVE_NOT_SERVED
    ] == [(f"{TABLE}.rows", "rows")]


@pytest.mark.parametrize(
    ("block", "field"),
    [
        (
            {"trend": {"metrics": [METRIC, live()]}},
            "sections.0.blocks.0.trend.metrics.1.from",
        ),
    ],
)
def test_from_outside_tables_and_tiles_is_not_served_yet(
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


TILES = "sections.0.blocks.0.kpi_tiles"
ENTITY_PAGE = "partners/[partner]"


def figure() -> dict[str, str]:
    """A column of the part without by: one figure, which takes no key."""
    return live(part="purchasing.total")


def tiles(*metrics: object, **more: Any) -> dict[str, Any]:
    return {"kpi_tiles": {"metrics": list(metrics), **more}}


def write_entity_page(root: Path, block: dict[str, Any]) -> list[Problem]:
    (root / f"pages/{ENTITY_PAGE}.yml").write_text(
        yaml.safe_dump({"page": "Partner", "sections": [{"blocks": [block]}]})
    )
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code != "blocks.unused_script"
    ]


def compiled_tiles(root: Path, path: str) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == path)
    return dict(page["sections"][0]["blocks"][0]["kpi_tiles"])


def test_the_build_writes_a_live_figure_beside_the_tiles(project: Path) -> None:
    assert findings(project, tiles(METRIC, figure())) == []
    built = compiled_tiles(project, "sales/overview")
    assert [tile["metric"] for tile in built["metrics"]] == [METRIC]
    assert built["live"] == [figure()]


def test_a_tile_on_the_entitys_page_takes_a_part_answered_by_its_key(
    project: Path,
) -> None:
    block = tiles(METRIC, live(), live("expected"), figure())
    assert write_entity_page(project, block) == []
    built = compiled_tiles(project, ENTITY_PAGE)
    assert [tile["metric"] for tile in built["metrics"]] == [METRIC]
    assert built["live"] == [live(), live("expected"), figure()]


@pytest.mark.parametrize("part", ["purchasing.on_order", "purchasing.by_country"])
def test_a_tile_off_the_entitys_page_takes_no_keyed_part(
    project: Path, part: str
) -> None:
    [found] = findings(project, tiles(METRIC, live(part=part)))
    assert (found.code, found.field, found.value) == (
        codes.APPS_PROVIDES_KEY,
        f"{TILES}.metrics.1.from",
        part,
    )
    assert "[partner].yml" in str(found.suggestion) or "[country].yml" in str(
        found.suggestion
    )
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(project)
    assert codes.APPS_PROVIDES_KEY in [each.code for each in refused.value.refusals]


def test_another_entitys_page_has_no_key_for_the_part(project: Path) -> None:
    [found] = write_entity_page(
        project, tiles(METRIC, live(part="purchasing.by_country"))
    )
    assert (found.code, found.field) == (
        codes.APPS_PROVIDES_KEY,
        f"{TILES}.metrics.1.from",
    )
    assert "[country].yml" in str(found.suggestion)


@pytest.mark.parametrize(
    ("block", "code", "field", "value", "suggestion"),
    [
        (
            tiles(METRIC, live(part="purchasng.total")),
            codes.APPS_UNKNOWN_APP,
            f"{TILES}.metrics.1.from",
            "purchasng",
            "purchasing",
        ),
        (
            tiles(METRIC, live(part="purchasing.totl")),
            codes.APPS_UNKNOWN_PART,
            f"{TILES}.metrics.1.from",
            "totl",
            "total",
        ),
        (
            tiles(METRIC, live("unit", "purchasing.total")),
            codes.APPS_UNKNOWN_COLUMN,
            f"{TILES}.metrics.1.column",
            "unit",
            "units",
        ),
        (
            tiles(figure(), METRIC),
            codes.APPS_LIVE_ORDER,
            f"{TILES}.metrics.0",
            "purchasing.total",
            "above it",
        ),
        (
            tiles(METRIC, figure(), figure()),
            codes.APPS_LIVE_REPEATED,
            f"{TILES}.metrics.2",
            "purchasing.total.units",
            "Remove the second units",
        ),
        (
            tiles(figure()),
            codes.APPS_LIVE_NO_METRIC,
            f"{TILES}.metrics",
            None,
            "Add a metric",
        ),
    ],
)
def test_a_wrong_live_figure_is_refused_once_with_what_would_pass(
    project: Path,
    block: dict[str, Any],
    code: str,
    field: str,
    value: str | None,
    suggestion: str,
) -> None:
    [found] = findings(project, block)
    assert (found.code, found.field, found.value) == (code, field, value)
    assert suggestion in str(found.suggestion)
    assert found.rule
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(project)
    assert code in [each.code for each in refused.value.refusals]


def test_drawn_tiles_take_no_live_figure_yet(project: Path) -> None:
    script(project)
    found = findings(project, tiles(METRIC, figure(), draw="comparison"))
    assert [
        (each.field, each.value)
        for each in found
        if each.code == codes.APPS_LIVE_NOT_SERVED
    ] == [(f"{TILES}.draw", "draw")]
