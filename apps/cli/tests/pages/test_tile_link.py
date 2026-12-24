"""A tile's link: the page its number opens, with the same group as the number."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages

ORDERS = "number_of_orders"
# The page project's metric of partners, the entity of partners/[partner].
PARTNERS = "number_of_partners"
FIELDS = {"country": "fct_orders.country", "is_gift": "fct_orders.is_gift"}
VALUES = {
    "datasets": {"shop": {"date": "fct_orders.order_month", "breakdowns": FIELDS}},
    "metrics": {f"shop.{ORDERS}": {"breakdowns": list(FIELDS)}},
}
FILTERS = [
    {"name": "period", "kind": "period", "default": "month_to_date"},
    {"name": "compare", "kind": "compare", "default": "prior_year"},
    {"name": "country", "dimension": "fct_orders.country"},
    {"name": "delivery", "dimension": "fct_orders.country"},
    {"name": "gift", "dimension": "fct_orders.is_gift"},
    {"name": "partner", "dimension": "partners.partner"},
]
DANISH = {"metric": ORDERS, "label": "Danish orders", "where": {"country": "DK"}}


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "semantic/models/shop.aml").write_text(
        "Model fct_orders { "
        "dimension order_id { type: 'text' primary_key: true } "
        "dimension country { type: 'text' } "
        "dimension is_gift { type: 'truefalse' } "
        "dimension order_month { type: 'date' } }\n"
        "Dataset shop { models: [fct_orders] "
        f"metric {ORDERS} {{ type: 'number' }} }}\n"
    )
    (page_project / "semantic/metric_values.yml").write_text(yaml.safe_dump(VALUES))
    shell = yaml.safe_load((page_project / "shell.yml").read_text())
    shell["filters"] = FILTERS
    (page_project / "shell.yml").write_text(yaml.safe_dump(shell))
    return page_project


def write(
    root: Path,
    entry: Any,
    opened: list[Any] | None = None,
    path: str = "sales/overview",
) -> None:
    """The tile on `path`, and the page sales/orders it may open."""
    (root / "pages/sales").mkdir(exist_ok=True)
    for name, document in (
        (
            path,
            {
                "page": "Sales overview",
                "filters": ["period", "compare", "country"],
                "sections": [{"blocks": [{"kpi_tiles": {"metrics": [entry]}}]}],
            },
        ),
        (
            "sales/orders",
            {
                "page": "Orders",
                "filters": opened
                if opened is not None
                else ["period", "compare", "country", "gift"],
                "sections": [],
            },
        ),
    ):
        (root / f"pages/{name}.yml").write_text(yaml.safe_dump(document))


def found(root: Path) -> list[str]:
    return [
        p.code for p in check_pages(root / "semantic", read_repo(root / "semantic"))
    ]


def refused(root: Path, entry: Any, opened: list[Any] | None = None) -> list[str]:
    write(root, entry, opened)
    codes_found = found(root)
    # A reserved path is refused by the page's own check, before its link is resolved.
    with pytest.raises((ProjectError, RefusalError)):
        page_catalog_json(root)
    return codes_found


def link_of(root: Path, path: str = "sales/overview") -> Any:
    assert check_pages(root / "semantic", read_repo(root / "semantic")) == []
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == path)
    return page["sections"][0]["blocks"][0]["kpi_tiles"]["metrics"][0]["link"]


def test_the_catalog_writes_every_filter_the_opened_page_lists(project: Path) -> None:
    entry = {
        "metric": ORDERS,
        "label": "Nordic gifts",
        "where": {"country": ["DK", "SE"], "is_gift": True},
        "link": "sales/orders",
    }
    write(project, entry)
    assert link_of(project) == {
        "page": "sales/orders",
        "title": "Orders",
        "filters": {
            "period": [],
            "compare": [],
            "country": ["DK", "SE"],
            "gift": ["true"],
        },
    }


def test_a_link_without_where_promises_no_value(project: Path) -> None:
    write(project, {"metric": ORDERS, "link": "sales/orders"})
    assert link_of(project)["filters"] == {
        "period": [],
        "compare": [],
        "country": [],
        "gift": [],
    }


def test_a_tile_on_an_entity_page_carries_its_key(project: Path) -> None:
    entry = {"metric": PARTNERS, "link": "sales/orders"}
    (project / "pages/partners/[partner].yml").unlink()
    write(project, entry, ["period", "compare", "partner"], "partners/[partner]")
    assert link_of(project, "partners/[partner]")["entity"] == "partner"


def test_an_entity_page_refuses_a_link_whose_page_cannot_take_the_key(
    project: Path,
) -> None:
    (project / "pages/partners/[partner].yml").unlink()
    write(
        project,
        {"metric": PARTNERS, "link": "sales/orders"},
        ["period", "compare"],
        "partners/[partner]",
    )
    assert codes.PAGES_LINK_FILTER_MISSING in found(project)


def test_a_link_to_its_own_page_is_refused(project: Path) -> None:
    entry = {**DANISH, "link": "sales/overview"}
    assert codes.PAGES_LINK_SELF in refused(project, entry)


def test_a_drawn_tile_takes_no_link(project: Path) -> None:
    write(project, {**DANISH, "link": "sales/orders"})
    page = project / "pages/sales/overview.yml"
    document = yaml.safe_load(page.read_text())
    document["sections"][0]["blocks"][0]["kpi_tiles"]["draw"] = "tiles"
    page.write_text(yaml.safe_dump(document))
    assert codes.PAGES_LINK_DRAW in found(project)


def test_a_tile_that_unfolds_opens_the_same_group(project: Path) -> None:
    write(project, {**DANISH, "link": "sales/orders"})
    plain = link_of(project)
    write(project, {**DANISH, "breakdown": "is_gift", "link": "sales/orders"})
    assert link_of(project) == plain


def test_a_dated_number_needs_the_period_on_the_opened_page(project: Path) -> None:
    entry = {**DANISH, "link": "sales/orders"}
    assert codes.PAGES_LINK_PERIOD_MISSING in refused(project, entry, ["country"])


def test_tiles_of_every_date_open_a_page_that_reads_every_date(project: Path) -> None:
    write(project, {**DANISH, "link": "sales/orders"})
    source, opened = (project / f"pages/sales/{n}.yml" for n in ("overview", "orders"))
    document = yaml.safe_load(source.read_text())
    document["sections"][0]["blocks"][0]["kpi_tiles"]["period"] = False
    source.write_text(yaml.safe_dump(document))
    assert codes.PAGES_LINK_PERIOD_DIFFERS in found(project)

    listed = yaml.safe_load(opened.read_text())
    tiles = {"metrics": [{"metric": ORDERS}], "period": False}
    listed["sections"] = [{"blocks": [{"kpi_tiles": tiles}]}]
    opened.write_text(yaml.safe_dump(listed))
    assert found(project) == []


def test_the_opened_page_lists_a_filter_on_each_where_field(project: Path) -> None:
    entry = {**DANISH, "link": "sales/orders"}
    assert codes.PAGES_LINK_FILTER_MISSING in refused(
        project, entry, ["period", "gift"]
    )


def test_the_opened_page_lists_one_filter_on_a_where_field(project: Path) -> None:
    entry = {**DANISH, "link": "sales/orders"}
    opened = ["period", "country", "delivery"]
    assert codes.PAGES_LINK_FIELD_REPEATED in refused(project, entry, opened)


def test_a_list_cannot_fill_a_filter_that_needs_one_value(project: Path) -> None:
    entry = {**DANISH, "where": {"country": ["DK", "SE"]}, "link": "sales/orders"}
    opened = ["period", {"name": "country", "needed": "one"}]
    assert codes.PAGES_LINK_NEEDED_ONE in refused(project, entry, opened)


def test_a_needed_filter_must_get_a_value(project: Path) -> None:
    entry = {**DANISH, "link": "sales/orders"}
    opened = ["period", "country", {"name": "gift", "needed": "one"}]
    assert codes.PAGES_LINK_NEEDED_OPEN in refused(project, entry, opened)


@pytest.mark.parametrize(
    ("link", "code"),
    [
        ("sales/nowhere", codes.PAGES_UNKNOWN_PAGE),
        ("book", codes.PAGES_RESERVED_PATH),
        ("partners/[partner]", codes.PAGES_LINK_PARAMETER),
    ],
)
def test_a_link_opens_a_page_of_the_project_with_no_parameter(
    project: Path, link: str, code: str
) -> None:
    assert code in refused(project, {**DANISH, "link": link})


def test_a_link_passes_one_value_to_a_pick_one_filter(project: Path) -> None:
    shell = yaml.safe_load((project / "shell.yml").read_text())
    next(f for f in shell["filters"] if f["name"] == "country")["pick"] = "one"
    (project / "shell.yml").write_text(yaml.safe_dump(shell))
    entry = {**DANISH, "where": {"country": ["DK", "SE"]}, "link": "sales/orders"}
    assert refused(project, entry) == [codes.PAGES_FILTER_CONFLICT]
