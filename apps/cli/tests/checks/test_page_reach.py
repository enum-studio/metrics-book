"""A page whose filter, entity or rows miss a figure is refused, by asking anfra."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.checks import page_reach
from metrics_book.checks.page_reach import (
    Pair,
    block_needs,
    check_root,
    needs_of,
)
from metrics_book.checks.registry import checks_for
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.metric_values import read_metric_values

MARKET = "markets.market"
ORDERS = "number_of_orders"
PARTNERS = "number_of_partners"


def model(name: str, *columns: str) -> str:
    """A column named for a day is a date; the rest are text."""
    fields = "\n".join(
        f"  dimension {column} {{ label: '{column}' "
        f"type: '{'date' if column.endswith('day') else 'text'}' "
        f"{'primary_key: true ' if column == f'{name}_id' else ''}"
        f"definition: @sql {{{{ #SOURCE.{column} }}}} ;; }}"
        for column in columns
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  data_source_name: 'serve'\n"
        f"  table_name: '{name}'\n{fields}\n"
        f"  measure count {{ label: 'Count' type: 'number' "
        f"definition: @aql count({name}.{columns[0]}) ;; }}\n}}\n"
    )


@pytest.fixture
def project(tmp_path: Path, repo_root: Path) -> Path:
    """Orders join to their market; partners join to nothing."""
    semantic = tmp_path / "semantic"
    (semantic / "models").mkdir(parents=True)
    (semantic / "datasets").mkdir()
    (tmp_path / "pages").mkdir()
    (tmp_path / "stack.yml").write_text("format: 5\n")
    (tmp_path / "compose.yml").write_bytes(
        (repo_root / "stack/compose.yml").read_bytes()
    )
    (semantic / "models/all.model.aml").write_text(
        model("orders", "orders_id", "market_id")
        + model("markets", "markets_id", "market")
        + model("partners", "partners_id", "tier")
    )
    metrics = "\n".join(
        f"  metric {name} {{ label: '{name}' type: 'number' "
        f"definition: @aql {source}.count ;; }}"
        for name, source in ((ORDERS, "orders"), (PARTNERS, "partners"))
    )
    (semantic / "datasets/sales.dataset.aml").write_text(
        "Dataset sales {\n  data_source_name: 'serve'\n"
        "  models: [orders, markets, partners]\n"
        "  relationships: [relationship(orders.market_id > markets.markets_id, true)]\n"
        f"{metrics}\n}}\n"
    )
    (tmp_path / "shell.yml").write_text(
        yaml.safe_dump({"filters": [{"name": "area", "dimension": MARKET}]})
    )
    return tmp_path


def write(
    project: Path,
    *blocks: dict[str, Any],
    name: str = "overview",
    filters: tuple[str, ...] = ("area",),
    **page: Any,
) -> Path:
    path = project / f"pages/{name}.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "page": "Overview",
                "filters": list(filters),
                **page,
                "sections": [{"blocks": list(blocks)}],
            }
        )
    )
    return path


def tiles(**inputs: Any) -> dict[str, Any]:
    return {"kpi_tiles": {"metrics": [ORDERS, PARTNERS], **inputs}}


def table(**inputs: Any) -> dict[str, Any]:
    return {
        "table": {
            "rows": MARKET,
            "columns": [ORDERS, PARTNERS],
            "period": False,
            **inputs,
        }
    }


def found(project: Path) -> list[tuple[str, str, object]]:
    return [
        (each.code, each.field, each.value) for each in check_root(project / "semantic")
    ]


def answered(
    project: Path, monkeypatch: pytest.MonkeyPatch, *missed: Pair
) -> list[tuple[str, str, object]]:
    """The findings where anfra would say that these pairs alone miss."""

    def reaches(_root: Path, pairs: list[Pair]) -> dict[Pair, str]:
        return {pair: "misses" if pair in missed else "reaches" for pair in pairs}

    monkeypatch.setattr(page_reach, "reaches", reaches)
    return found(project)


def test_anfra_decides_what_a_filter_the_entity_and_the_rows_reach(
    project: Path, docker_engine: None
) -> None:
    path = write(project, tiles(), table())
    write(project, tiles(), name="[market]", filters=())
    problems = check_root(project / "semantic")
    tile, both = "sections.0.blocks.0.kpi_tiles", "sections.0.blocks.1.table"
    # The entity page, the overview's tiles, its table by filter and by rows.
    # Orders join to their market, so no finding names them.
    assert [(p.path.stem, p.code, p.field, p.value) for p in problems] == [
        ("[market]", "pages.filter_unreached", tile, PARTNERS),
        ("overview", "pages.filter_unreached", tile, PARTNERS),
        ("overview", "pages.filter_unreached", both, PARTNERS),
        ("overview", "pages.rows_unreached", both, PARTNERS),
    ]
    entity, shown, _, rows = problems
    assert f"filtered by market ({MARKET})" in entity.rule
    assert f"filtered by area ({MARKET})" in shown.rule
    assert f"ignores: {{{PARTNERS}: [area]}} on the kpi_tiles" in shown.suggestion
    assert f"ignores: {{{PARTNERS}: [{MARKET}]}} on the table" in rows.suggestion
    assert "kpi_tiles" in path.read_text().splitlines()[shown.line - 1]


def test_a_field_anfra_refuses_is_named_and_cannot_be_ignored(
    project: Path, docker_engine: None
) -> None:
    (project / "semantic/models/stores.model.aml").write_text(
        model("stores", "stores_id", "store")
    )
    (project / "shell.yml").write_text(
        yaml.safe_dump({"filters": [{"name": "shop", "dimension": "stores.store"}]})
    )
    meant = {ORDERS: ["shop"], PARTNERS: ["shop"]}
    write(project, tiles(ignores=meant), filters=("shop",))
    problems = check_root(project / "semantic")
    assert [(p.code, p.value) for p in problems] == [
        ("pages.filter_unreached", ORDERS),
        ("pages.filter_unreached", PARTNERS),
    ]
    assert problems[0].suggestion.endswith("add stores and its join to sales")


def test_a_filter_that_only_picks_days_does_not_reach(
    project: Path, docker_engine: None
) -> None:
    """Partners have no market, and share a calendar with the orders that do. A
    balance on its last day and a plan have one, so they follow it."""
    semantic = project / "semantic"
    (semantic / "models/all.model.aml").write_text(
        model("orders", "orders_id", "market_id", "order_day")
        + model("markets", "markets_id", "market")
        + model("partners", "partners_id", "tier", "signed_day")
        + model("dates", "calendar_day", "weekday_name")
        + model("stock", "stock_id", "market_id", "stock_day")
        + model("plans", "plans_id", "market_id", "plan_day")
    )
    balance, last, plan = "latest_stock", "stock_on_the_calendars_last_day", "plan"
    last_day = "count(stock.stock_id) | where({0} == max({0}))"
    metrics = "".join(
        f"  metric {name} {{ label: '{name}' type: 'number' "
        f"definition: @aql {aql} ;; }}\n"
        for name, aql in (
            (balance, last_day.format("stock.stock_day")),
            (last, last_day.format("dates.calendar_day")),
            (plan, "count(plans.plans_id)"),
        )
    )
    dataset = semantic / "datasets/sales.dataset.aml"
    text = dataset.read_text()
    joins = "relationship(orders.market_id > markets.markets_id, true)"
    assert joins in text
    dataset.write_text(
        text.replace("models: [", "models: [dates, stock, plans, ")
        .replace(
            joins,
            f"{joins},\n"
            "    relationship(stock.market_id > markets.markets_id, true),\n"
            "    relationship(plans.market_id > markets.markets_id, true),\n"
            "    relationship(stock.stock_day > dates.calendar_day, true),\n"
            "    relationship(plans.plan_day > dates.calendar_day, true),\n"
            "    relationship(orders.order_day > dates.calendar_day, true),\n"
            "    relationship(partners.signed_day > dates.calendar_day, true)",
        )
        .replace("  metric ", f"{metrics}  metric ", 1)
    )
    weekday, day = "dates.weekday_name", "dates.calendar_day"
    pairs = [
        Pair("sales", metric, field)
        for metric in (PARTNERS, ORDERS)
        for field in (MARKET, weekday, day, "partners.tier")
    ] + [Pair("sales", metric, MARKET) for metric in (balance, last, plan)]
    answers = page_reach.reaches(semantic, pairs)
    assert {(p.metric, p.field): answers[p] for p in pairs} == {
        (PARTNERS, MARKET): "days",
        (ORDERS, MARKET): "reaches",
        # The calendar's own fields are there to pick days.
        (PARTNERS, weekday): "reaches",
        (PARTNERS, day): "reaches",
        (ORDERS, weekday): "reaches",
        (ORDERS, day): "reaches",
        (PARTNERS, "partners.tier"): "reaches",
        (ORDERS, "partners.tier"): "days",
        (balance, MARKET): "reaches",
        (last, MARKET): "reaches",
        (plan, MARKET): "reaches",
    }
    write(project, tiles())
    [problem] = check_root(semantic)
    assert (problem.code, problem.value) == ("pages.filter_unreached", PARTNERS)
    assert "picks the days on which markets has a row" in problem.rule
    write(project, tiles(ignores={PARTNERS: ["area"]}))
    assert check_root(semantic) == []


MISSED = Pair("sales", PARTNERS, MARKET)


def test_ignores_covers_only_the_metric_and_the_filter_it_names(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(project, table(ignores={PARTNERS: ["area", MARKET]}))
    assert answered(project, monkeypatch, MISSED) == []
    # The filter alone: the rows still repeat the total.
    write(project, table(ignores={PARTNERS: ["area"]}))
    assert answered(project, monkeypatch, MISSED) == [
        ("pages.rows_unreached", "sections.0.blocks.0.table", PARTNERS)
    ]
    # One block's word is not another's.
    write(project, tiles(ignores={PARTNERS: ["area"]}), tiles())
    assert answered(project, monkeypatch, MISSED) == [
        ("pages.filter_unreached", "sections.0.blocks.1.kpi_tiles", PARTNERS)
    ]


def test_an_ignored_name_that_reaches_or_is_not_there_is_refused(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(project, tiles(ignores={ORDERS: ["area"], PARTNERS: ["aera"]}))
    at = "sections.0.blocks.0.kpi_tiles"
    assert answered(project, monkeypatch, MISSED) == [
        ("pages.filter_unreached", at, PARTNERS),
        ("pages.ignores_unused", f"{at}.ignores.{ORDERS}", "area"),
        ("pages.ignores_unused", f"{at}.ignores.{PARTNERS}", "aera"),
    ]


def test_a_heat_is_asked_by_its_own_places() -> None:
    orders, partners = ({"dataset": "sales", "metric": m} for m in (ORDERS, PARTNERS))
    asked = block_needs(
        "map",
        {
            "points": "stores.store",
            "metrics": [orders],
            "heat": {"points": "areas.area", "metric": partners},
        },
        {},
    )
    assert set(asked) == {
        (("sales", ORDERS), None),
        (("sales", ORDERS), ("rows", "stores.store")),
        (("sales", PARTNERS), None),
        (("sales", PARTNERS), ("rows", "areas.area")),
    }


@pytest.mark.parametrize(("kind", "waived"), [("custom", True), ("kpi_tiles", False)])
def test_only_a_script_may_ignore_what_anfra_refuses(
    project: Path, monkeypatch: pytest.MonkeyPatch, kind: str, waived: bool
) -> None:
    block: dict[str, Any] = {"metrics": [PARTNERS]}
    if kind == "custom":
        # A script no page uses is refused, so only the drawn block has one.
        (project / "blocks").mkdir()
        (project / "blocks/drawing.js").write_text("mb.ready();\n")
        block |= {"script": "drawing", "datasets": ["sales"]}
    monkeypatch.setattr(
        page_reach, "reaches", lambda _root, pairs: dict.fromkeys(pairs, "refused")
    )
    refused = [("pages.filter_unreached", f"sections.0.blocks.0.{kind}", PARTNERS)]
    write(project, {kind: block})
    assert found(project) == refused
    write(project, {kind: {**block, "ignores": {PARTNERS: ["area"]}}})
    assert found(project) == ([] if waived else refused)


def test_a_page_without_the_filter_asks_nothing(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(project, tiles(), filters=())
    assert answered(project, monkeypatch, MISSED) == []


def test_a_sub_pages_filter_is_refused_at_its_parents_header(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tab = "[market]/usage"

    def pages(header: dict[str, Any], own: tuple[str, ...] = ()) -> None:
        write(
            project,
            name="[market]",
            filters=own,
            subpages=["usage"],
            header={"dataset": "sales", **header},
        )
        write(project, name=tab, filters=("area",))

    (project / "pages/[market]").mkdir()
    fact = {"facts": [{"metric": PARTNERS, "label": "Partners"}]}
    refused = ("pages.filter_unreached", "header", PARTNERS)
    # Both pages are read for the entity, and the parent alone answers for it.
    pages(fact)
    assert answered(project, monkeypatch, MISSED) == [refused, refused]
    problems = check_root(project / "semantic")
    assert {p.path.stem for p in problems} == {"[market]"}
    assert [f"sub page {tab} is filtered by area" in p.rule for p in problems] == [
        False,
        True,
    ]
    # The parent's header is where it is said to be meant.
    pages({**fact, "ignores": {PARTNERS: ["market", "area"]}})
    assert answered(project, monkeypatch, MISSED) == []
    # A filter both pages list is refused once.
    pages(fact, ("area",))
    assert answered(project, monkeypatch, MISSED) == [refused, refused]


def test_ignores_never_reaches_the_served_page(project: Path) -> None:
    write(project, tiles(ignores={PARTNERS: ["area"]}))
    assert "ignores" not in page_catalog_json(project)


def test_every_split_of_a_table_is_asked(project: Path) -> None:
    split = {
        "columns": [ORDERS],
        "rows": [
            {"dimension": MARKET, "button": "Market"},
            {"dimension": "orders.market_id", "button": "Market id"},
        ],
    }
    write(project, table(**split), filters=())
    needs = needs_of(json.loads(page_catalog_json(project)), {})
    assert {(need.pair.metric, need.name) for need in needs} == {
        (ORDERS, MARKET),
        (ORDERS, "orders.market_id"),
    }


def test_the_ecommerce_template_follows_its_filters(
    repo_root: Path, docker_engine: None
) -> None:
    home = repo_root / "templates/ecommerce"
    values = read_metric_values(home / "semantic")
    assert needs_of(json.loads(page_catalog_json(home)), values)
    assert found(home) == []


def test_page_reach_is_registered(repo_root: Path) -> None:
    home = repo_root / "templates/ecommerce"
    for path in (
        home / "shell.yml",
        home / "pages/management/areas.yml",
        home / "semantic/metric_values.yml",
        home / "semantic/datasets/ecommerce_sales.dataset.aml",
    ):
        assert "page_reach" in {c.name for c in checks_for([path], all=False)}
