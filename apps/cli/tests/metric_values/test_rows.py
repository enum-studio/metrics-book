"""`rows` in metric_values.yml: the columns of the rows behind a number."""

import json
import re
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from subprocess import CompletedProcess
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks import metric_values
from metrics_book.checks.metric_values import Finding, check_root, row_notes
from metrics_book.cli import app
from metrics_book.project.row_columns import names_read, way_to
from metrics_book.semantic_rules.aml import AmlField, read_repo

FIELD = "  dimension {name} {{ label: '{label}' type: '{type}' {key} }}\n"


def model(name: str, *fields: str) -> str:
    """A model whose first field is its key, unless it is written `-field`."""
    lines = "".join(
        FIELD.format(
            name=each.lstrip("-"),
            label=each.lstrip("-").replace("_", " ").capitalize(),
            type="text",
            key="primary_key: true" if at == 0 and each[0] != "-" else "",
        )
        for at, each in enumerate(fields)
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  data_source_name: 'serve'\n"
        f"  table_name: 'marts.{name}'\n{lines}}}\n"
    )


AML = (
    model("lines", "line_id", "order_id", "product_id", "channel")
    + model("orders", "order_id", "order_number", "city_id")
    + model("products", "product_id", "title")
    + model("cities", "city_id", "city")
    + model("refunds", "refund_id", "order_id", "reason")
    + model("visits", "-day", "visitors")
    + model("stores", "store_id", "store")
    + model("unused", "unused_id")
    + """
Dataset sales {
  data_source_name: 'serve'
  models: [lines, orders, products, cities, refunds, visits, stores]
  relationships: [
    relationship(lines.order_id > orders.order_id, true),
    relationship(lines.product_id > products.product_id, true, 'one_way'),
    relationship(orders.city_id > cities.city_id, true, 'one_way'),
    relationship(refunds.order_id > orders.order_id, true),
    relationship(lines.channel > stores.store_id, false)
  ]
  metric line_count {
    label: 'Lines'
    type: 'number'
    definition: @aql count(lines.line_id) ;;
  }
  metric order_count {
    label: 'Orders'
    type: 'number'
    definition: @aql count(orders.order_id) ;;
  }
}
Dataset traffic {
  data_source_name: 'serve'
  models: [visits, stores]
  metric visitors {
    label: 'Visitors'
    type: 'number'
    definition: @aql sum(visits.visitors) ;;
  }
}
"""
)


@pytest.fixture
def project(tmp_path: Path, repo_root: Path) -> Path:
    shutil.copy(repo_root / "examples/ecommerce/stack.yml", tmp_path)
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/all.aml").write_text(AML)
    return tmp_path


def write(project: Path, **document: object) -> Path:
    semantic = project / "semantic"
    (semantic / "metric_values.yml").write_text(yaml.safe_dump(document))
    return semantic


def choose(project: Path, **rows: object) -> Path:
    return write(project, rows=rows)


def choose_for(project: Path, metric: str, **rows: object) -> Path:
    return write(project, metrics={metric: {"rows": rows}})


def answering(monkeypatch: pytest.MonkeyPatch, *refused: str) -> list[str]:
    """Stands in for anfra, which refuses a query with one of these fields."""
    asked: list[str] = []

    def run(_container: str, *words: str) -> CompletedProcess[str]:
        asked.append(words[-1])
        no = any(field in words[-1] for field in refused)
        return CompletedProcess(words, int(no), "", "valid: false" if no else "")

    @contextmanager
    def serving(_image: str, repo: Path, _mounts: object = ()) -> Iterator[str]:
        yield str(repo)

    monkeypatch.setattr(metric_values, "anfra_image", lambda _root: "anfra")
    monkeypatch.setattr(metric_values, "require_image", lambda _image: None)
    monkeypatch.setattr(metric_values, "stage", lambda *_: None)
    monkeypatch.setattr(metric_values, "serving", serving)
    monkeypatch.setattr(metric_values, "run_anfra", run)
    return asked


@pytest.mark.parametrize(
    ("rows", "code", "field", "value", "suggested"),
    [
        (
            {"line": ["lines.channel"]},
            "rows_unknown_model",
            "rows.line",
            "line",
            "lines",
        ),
        (
            {"unused": ["unused.unused_id"]},
            "rows_unknown_model",
            "rows.unused",
            "unused",
            "Remove rows.unused",
        ),
        (
            {"visits": ["visits.day"]},
            "rows_no_key",
            "rows.visits",
            "visits",
            "primary_key: true",
        ),
        (
            {"lines": ["products.titel"]},
            "unknown_field",
            "rows.lines",
            "products.titel",
            "products.title",
        ),
        # An order has several lines, and a line's order several refunds.
        (
            {"orders": ["lines.channel"]},
            "rows_repeat",
            "rows.orders",
            "lines.channel",
            "mb metric columns orders",
        ),
        (
            {"lines": ["refunds.reason"]},
            "rows_repeat",
            "rows.lines",
            "refunds.reason",
            "mb metric columns lines",
        ),
        # An inactive relationship is none.
        (
            {"lines": ["stores.store"]},
            "rows_unreachable",
            "rows.lines",
            "stores.store",
            "relationship(lines.<id> > stores.<key>, true, 'one_way')",
        ),
    ],
)
def test_refuses_a_column_no_list_can_show(
    project: Path,
    rows: dict[str, object],
    code: str,
    field: str,
    value: str,
    suggested: str,
) -> None:
    [finding] = check_root(choose(project, **rows))
    assert (finding.code, finding.field, finding.value) == (
        f"metric_values.{code}",
        field,
        value,
    )
    assert finding.rule
    assert suggested in finding.suggestion
    # One metric's own choice is held to the same, and named by its setting.
    metric = "metrics.sales.line_count"
    [own] = check_root(choose_for(project, "sales.line_count", **rows))
    assert (own.code, own.field, own.value) == (
        finding.code,
        f"{metric}.{field}",
        value,
    )


def test_holds_a_metrics_choice_to_the_models_of_its_own_dataset(
    project: Path,
) -> None:
    rows = {"lines": ["lines.channel"]}
    [finding] = check_root(choose_for(project, "traffic.visitors", **rows))
    assert (finding.code, finding.field, finding.value) == (
        "metric_values.rows_unknown_model",
        "metrics.traffic.visitors.rows.lines",
        "lines",
    )
    assert "traffic" in finding.rule
    # A metric no dataset has is one mistake, not two.
    [unknown] = check_root(choose_for(project, "sales.lines", **rows))
    assert unknown.code == "metric_values.unknown_metric"


@pytest.mark.parametrize(
    "columns",
    [
        [],
        ["lines.channel", "lines.channel"],
        ["channel"],
        [f"lines.c{n}" for n in range(8)],
    ],
)
def test_takes_one_to_seven_fields_once_each(project: Path, columns: list[str]) -> None:
    for semantic in (
        choose(project, lines=columns),
        choose_for(project, "sales.line_count", lines=columns),
    ):
        findings = check_root(semantic)
        assert {each.code for each in findings} == {"metric_values.schema"}


def test_asks_anfra_for_the_list_and_names_the_column_it_refuses(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    semantic = choose(
        project, lines=["orders.order_number", "cities.city", "lines.channel"]
    )
    asked = answering(monkeypatch)
    assert check_root(semantic) == []
    # The row's own columns need no join, so there is nothing to ask of them.
    assert asked == [
        "explore { dimensions { lines.line_id, orders.order_number, cities.city } "
        "measures { listed: count(lines.line_id) } }"
    ]
    answering(monkeypatch, "cities.city")
    [finding] = check_root(semantic)
    assert (finding.code, finding.field, finding.value) == (
        "metric_values.unreachable_field",
        "rows.lines",
        "cities.city",
    )


def test_asks_anfra_once_for_a_list_several_settings_choose(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    rows = {"lines": ["cities.city"]}
    semantic = write(project, rows=rows, metrics={"sales.line_count": {"rows": rows}})
    asked = answering(monkeypatch)
    assert check_root(semantic) == []
    assert len(asked) == 1
    answering(monkeypatch, "cities.city")
    assert {each.field for each in check_root(semantic)} == {
        "rows.lines",
        "metrics.sales.line_count.rows.lines",
    }
    # Both can drop a row, and each is noted where it is written.
    assert len(row_notes(semantic)) == 2


# Orders name the customer they count, and may have a country of their own.
SHAPES = """
Dataset shop {{
  data_source_name: 'serve'
  models: [buys, buyers, countries]
  relationships: [{joins}]
  metric buyer_count {{
    label: 'Buyers'
    type: 'number'
    definition: @aql count_distinct(buys.buyer_id) | where(buys.status == 'paid') ;;
  }}
  metric known_buyers {{
    label: 'Known'
    type: 'number'
    definition: @aql count(buyers.buyer_id) ;;
  }}
}}
"""
BUYER = "relationship(buys.buyer_id > buyers.buyer_id, true)"
PAYER = "relationship(buys.payer_id > buyers.buyer_id, true)"
SHIPS = "relationship(buys.country_id > countries.country_id, true)"
LIVES = "relationship(buyers.country_id > countries.country_id, true, 'one_way')"


TO_PAYER = (
    "| with_relationships(relationship(buys.buyer_id > buyers.buyer_id, false), "
    "relationship(buys.payer_id > buyers.buyer_id, true))"
)


def shaped(project: Path, *joins: str, counts: str = "") -> Path:
    (project / "semantic/shop.aml").write_text(
        model("buys", "buy_id", "buyer_id", "payer_id", "country_id", "status")
        + model("buyers", "buyer_id", "name", "country_id")
        + model("countries", "country_id", "country")
        + SHAPES.format(joins=", ".join(joins)).replace(
            "where(buys.status == 'paid')", f"where(buys.status == 'paid') {counts}"
        )
    )
    return choose(project, buyers=["buyers.name", "countries.country"])


def compiled(key: str, *columns: str) -> str:
    return (
        f"explore {{ dimensions {{ {', '.join([key, *columns])} }} "
        f"measures {{ listed: count({key}) }} }}"
    )


def test_compiles_a_distinct_counts_list_by_the_field_it_counts(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    semantic = shaped(project, BUYER, LIVES)
    asked = answering(monkeypatch)
    assert check_root(semantic) == []
    assert asked == [
        compiled("buys.buyer_id", "buyers.name", "countries.country"),
        compiled("buyers.buyer_id", "countries.country"),
    ]
    assert row_notes(semantic) == []
    # What anfra refuses there is refused here.
    answering(monkeypatch, "{ buys.buyer_id, buyers.name }", "buyers.name, countries")
    [finding] = check_root(semantic)
    assert (finding.code, finding.value) == (
        "metric_values.unreachable_field",
        "buyers.name",
    )


def test_notes_a_column_that_is_not_surely_the_counted_things(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    semantic = shaped(project, BUYER, LIVES, SHIPS)
    asked = answering(monkeypatch)
    assert check_root(semantic) == []
    assert asked == [
        compiled("buys.buyer_id", "buyers.name"),
        compiled("buyers.buyer_id", "countries.country"),
    ]
    [note] = row_notes(semantic)
    assert (note.code, note.value) == (
        "metric_values.rows_unused",
        "countries.country",
    )
    assert "buys.buyer_id" in note.rule
    # With two ways to the buyer, none of the columns is surely theirs.
    both = row_notes(shaped(project, BUYER, PAYER, LIVES))
    assert [each.value for each in both] == ["buyers.name", "countries.country"]


def test_refuses_a_column_only_the_counting_rows_reach(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    answering(monkeypatch)
    [finding] = check_root(shaped(project, BUYER, SHIPS))
    assert (finding.code, finding.value) == (
        "metric_values.rows_repeat",
        "countries.country",
    )


def test_refuses_a_model_reached_two_ways(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shaped(project, BUYER, LIVES, SHIPS)
    semantic = choose(project, buys=["countries.country", "buyers.name"])
    answering(monkeypatch)
    [finding] = check_root(semantic)
    assert (finding.code, finding.field, finding.value) == (
        "metric_values.unreachable_field",
        "rows.buys",
        "countries.country",
    )
    assert "buys.country_id > countries.country_id" in finding.rule
    assert "buyers.country_id > countries.country_id" in finding.rule
    assert "inactive in shop" in finding.suggestion
    answer = columns(project, "buys")
    assert answer["not_possible"] == [
        {"model": "countries", "reason": "unreachable_field"}
    ]
    models = columns(project, "buyers")["models"]
    assert isinstance(models, list)
    assert {
        each["model"]: (way["only_way"], way["left_out_of_counts"])
        for each in models
        for way in each["datasets"]
    } == {"buyers": (True, []), "countries": (True, ["buys.buyer_id"])}


@pytest.mark.parametrize("operator", ["<", "=", "==", ">=", "<=", "!="])
@pytest.mark.parametrize("active", ["true", "false"])
def test_counts_a_join_with_another_operator_as_a_way(
    project: Path, monkeypatch: pytest.MonkeyPatch, operator: str, active: str
) -> None:
    other = f"relationship(buyers.buyer_id {operator} buys.payer_id, {active})"
    shaped(project, BUYER, other)
    semantic = choose(project, buys=["buyers.name"])
    answering(monkeypatch)
    [finding] = check_root(semantic)
    assert (finding.code, finding.field, finding.value) == (
        "metric_values.unreachable_field",
        "rows.buys",
        "buyers.name",
    )
    written = f"buyers.buyer_id {operator} buys.payer_id"
    assert finding.rule.count(written) == 1
    assert f"Write {written} with > or -" in finding.suggestion
    assert columns(project, "buys")["not_possible"] == [
        {"model": "buyers", "reason": "unreachable_field"},
        {"model": "countries", "reason": "rows_unreachable"},
    ]


WAYS = json.loads(Path(__file__).with_name("ways.json").read_text())


@pytest.mark.parametrize("case", WAYS, ids=[case["name"] for case in WAYS])
def test_finds_the_one_way_the_api_finds(tmp_path: Path, case: dict[str, Any]) -> None:
    """The cases metric-rows-joins.test.ts holds the api to."""
    models = sorted({each for a, _, b, _ in case["joins"] for each in (a, b)})
    blocks, joins = "", []
    for a, operator, b, active in case["joins"]:
        on = str(active).lower()
        if operator == "interval":
            blocks += (
                f"Relationship {a}_in_{b} {{ type: 'many_to_many' from: r({a}.{a}_id) "
                f"to: r({b}.{b}_id) match: @aql {a}.{a}_id <= {b}.{b}_id ;; }}\n"
            )
            joins.append(f"relationship({a}_in_{b}, {on})")
        else:
            joins.append(f"relationship({a}.{b}_id {operator} {b}.{b}_id, {on})")
    (tmp_path / "all.aml").write_text(
        "".join(
            model(name, f"{name}_id", *(f"{m}_id" for m in models if m != name))
            for name in models
        )
        + blocks
        + f"Dataset shop {{ data_source_name: 'serve' models: [{', '.join(models)}] "
        f"relationships: [{', '.join(joins)}] }}\n"
    )
    (dataset,) = [each for each in read_repo(tmp_path) if each.kind == "dataset"]
    way = way_to(dataset, case["from"], case["to"])
    found = "none" if way is None else "only" if way.only else "unsure"
    assert found == case["way"]


OPEN = (
    "Relationship order_open { type: 'many_to_many' from: r(buys.buy_id) "
    "to: r(buyers.buyer_id) match: @aql buys.status <= buyers.name ;; }\n"
)


def test_names_an_interval_join_beside_the_join_of_a_column(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = project / "semantic/shop.aml"
    answering(monkeypatch)

    def found(*joins: str) -> list[Finding]:
        shaped(project, *joins)
        path.write_text(path.read_text() + OPEN)
        return check_root(choose(project, buys=["buyers.name"]))

    [finding] = found(BUYER, "relationship(order_open, true)")
    assert (finding.code, finding.value) == (
        "metric_values.unreachable_field",
        "buyers.name",
    )
    assert "buys.buyer_id > buyers.buyer_id" in finding.rule
    assert "order_open (many_to_many)" in finding.rule
    assert finding.suggestion.startswith("Make order_open inactive in shop, as ")
    assert "with > or -" not in finding.suggestion
    assert "all but one" not in finding.suggestion
    # What it suggests passes.
    assert found(BUYER, "relationship(order_open, false)") == []
    [both] = found(BUYER, PAYER, "relationship(order_open, true)")
    assert "Make all but one of the others inactive in shop" in both.suggestion
    # An interval join alone leads nowhere a row finds one of.
    [alone] = found("relationship(order_open, true)")
    assert alone.code == "metric_values.rows_repeat"


def left_out(semantic: Path) -> list[Finding]:
    """The notes of what a list leaves out, where `mb check` refuses nothing."""
    assert check_root(semantic) == []
    return [n for n in row_notes(semantic) if n.code == "metric_values.rows_unused"]


def test_notes_a_dimension_worked_out_over_a_join_that_is_not_sure(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = project / "semantic/shop.aml"
    answering(monkeypatch)

    def found(*joins: str) -> list[Finding]:
        shaped(project, *joins)
        text = path.read_text() + OPEN
        # What the buys call their buyer, through one more field of their own.
        own = "".join(
            f"dimension {name} {{ type: 'text' definition: @aql {of} ;; }} "
            for name, of in (("who", "buys.named"), ("named", "buyers.name"))
        )
        path.write_text(text.replace("Model buys {\n", f"Model buys {{\n{own}", 1))
        return left_out(choose(project, buys=["buys.who"]))

    assert found(BUYER) == []
    assert found(BUYER, "relationship(order_open, false)") == []
    [beside] = found(BUYER, "relationship(order_open, true)")
    assert (beside.code, beside.value) == (
        "metric_values.rows_unused",
        "buys.who",
    )
    assert "it is worked out from buyers" in beside.rule
    assert "order_open (many_to_many)" in beside.rule
    assert (
        "To show it there: Make order_open inactive in shop, as " in beside.suggestion
    )


NAMES = json.loads(Path(__file__).with_name("names.json").read_text())


@pytest.mark.parametrize("case", NAMES, ids=[case["definition"] for case in NAMES])
def test_reads_what_a_definition_names_or_says_it_is_not_certain(
    case: dict[str, Any],
) -> None:
    """The catalog sync hands these names to the api, which reads no definition."""
    field = AmlField(
        kind="dimension",
        name="worked",
        owner="shop",
        label=None,
        type=None,
        description=None,
        hidden=False,
        primary_key=False,
        tags=(),
        format=None,
        path=Path("shop.aml"),
        start_line=1,
        end_line=1,
        definition=case["definition"],
        aql=case["aql"],
    )
    assert names_read(field) == case["names"]


def worked_out(project: Path, model_name: str, definition: str, *joins: str) -> None:
    """The shop, with a dimension `worked` on one of its models."""
    shaped(project, *joins)
    path = project / "semantic/shop.aml"
    field = f"dimension worked {{ type: 'text' definition: {definition} ;; }}"
    measure = "measure spent { type: 'number' definition: @aql sum(buys.buy_id) ;; }"
    text = re.sub(
        r"Model buys \{\n", lambda found: f"{found[0]}{measure}\n", path.read_text()
    )
    path.write_text(
        text.replace(f"Model {model_name} {{\n", f"Model {model_name} {{\n{field}\n")
    )


def not_possible(project: Path, model_name: str) -> dict[str, object]:
    refused = columns(project, model_name)["not_possible"]
    assert isinstance(refused, list)
    return {each["column"]: each["reason"] for each in refused if "column" in each}


def test_takes_a_worked_out_dimension_over_its_own_models_way_alone(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A buyer's country is the one the buyer lives in, not the one a buy ships to.
    test_rows_ways_against_anfra.py shows what anfra does with each shape."""
    answering(monkeypatch)
    own = ("buyers", "@aql countries.country")
    for joins in ((BUYER, LIVES), (BUYER, LIVES, SHIPS), (SHIPS, LIVES, BUYER)):
        worked_out(project, *own, *joins)
        semantic = choose(project, buys=["buyers.worked"], buyers=["buyers.worked"])
        assert left_out(semantic) == []
        # The count of buyers shows it too. The shop's BUYER is a two-way join.
        assert {note.code for note in row_notes(semantic)} == {
            "metric_values.rows_two_way"
        }
        assert not_possible(project, "buys") == {}
        # One worked out from that goes on from the buyers as well.
        path = project / "semantic/shop.aml"
        far = "dimension far { type: 'text' definition: @aql buyers.worked ;; }"
        path.write_text(
            path.read_text().replace("Model buys {\n", f"Model buys {{\n{far}\n")
        )
        assert left_out(choose(project, buys=["buys.far"])) == []
    for joins, several in (
        ((BUYER, SHIPS), "none does"),
        ((BUYER, SHIPS, LIVES.replace("true", "false")), "none does"),
        ((BUYER, LIVES, LIVES.replace(">", ">=")), "several do, over"),
    ):
        worked_out(project, *own, *joins)
        [finding] = left_out(choose(project, buys=["buyers.worked"]))
        assert (
            "worked out from countries, so one way alone may lead there from buyers"
            in finding.rule
        )
        assert several in finding.rule
        assert finding.suggestion
        # And the command an agent picks from does not offer it.
        assert not_possible(project, "buys") == {"buyers.worked": "worked_out_unsure"}


@pytest.mark.parametrize(
    ("definition", "why"),
    [
        (f"@aql {text}", f"worked out from {named}, and a list is sure only")
        for text, named in (
            ("buyer_count | dimensionalize(buyers.buyer_id)", "buyer_count"),
            ("buys.spent | dimensionalize(buyers.buyer_id)", "buys.spent"),
            ("count(buys)", "buys"),
            ("buys | count()", "buys"),
            ("concat(buyers.name, unheard_of)", "unheard_of"),
            ("buyers.unheard_of", "buyers.unheard_of"),
        )
    ]
    + [
        (text, "holds something that a list cannot read for certain")
        for text in (
            f"@aql max(buys.status) | with_relationships({BUYER})",
            "@aql buyers . name",
            "@sql upper(buyers.name)",
        )
    ],
)
def test_leaves_out_a_dimension_worked_out_from_what_is_not_certain(
    project: Path, monkeypatch: pytest.MonkeyPatch, definition: str, why: str
) -> None:
    asked = answering(monkeypatch, "buyers.worked")
    worked_out(project, "buyers", definition, BUYER)
    [finding] = left_out(choose(project, buys=["buyers.worked"]))
    assert why in finding.rule and "does not fail the check" in finding.rule
    assert "without with_relationships" in finding.suggestion
    # anfra is not asked for a column that no list takes.
    assert not any("buyers.worked" in aql for aql in asked)
    assert not_possible(project, "buys") == {"buyers.worked": "worked_out_unsure"}


def test_takes_a_dimension_that_adds_up_its_own_models_rows(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    answering(monkeypatch)
    for model_name, told in (
        ("buyers", "@aql max(buys.status)"),
        ("buys", "@aql buys.spent | dimensionalize(buys.status)"),
        ("buys", "@aql spent | dimensionalize(buys.status)"),
    ):
        worked_out(project, model_name, told, BUYER)
        chosen = choose(project, buys=[f"{model_name}.worked"])
        assert left_out(chosen) == []
    # A measure is followed to what it adds up.
    path = project / "semantic/shop.aml"
    path.write_text(
        path.read_text().replace("sum(buys.buy_id)", "max(countries.country)")
    )
    [finding] = left_out(chosen)
    assert "worked out from countries, so one way alone" in finding.rule
    assert "join buys to countries in shop" in finding.suggestion


@pytest.mark.parametrize("name", ["buyer_count", "buyers"])
def test_takes_no_measure_that_shares_its_name_with_a_metric_or_a_model(
    project: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    answering(monkeypatch)
    worked_out(project, "buys", "@aql spent | dimensionalize(buys.status)", BUYER)
    chosen = choose(project, buys=["buys.worked"])
    assert left_out(chosen) == []
    path = project / "semantic/shop.aml"
    path.write_text(re.sub(r"\bspent\b", name, path.read_text()))
    [finding] = left_out(chosen)
    assert f"worked out from {name}, and a list is sure only" in finding.rule
    # With its model before it, the name is the measure's alone.
    path.write_text(path.read_text().replace(f"@aql {name} |", f"@aql buys.{name} |"))
    assert left_out(chosen) == []


def test_says_which_model_a_dataset_lacks_for_a_column(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    answering(monkeypatch)
    worked_out(project, "buyers", "@aql countries.country", BUYER, LIVES)
    path = project / "semantic/shop.aml"
    path.write_text(
        path.read_text() + "Dataset small { data_source_name: 'serve' "
        f"models: [buys, buyers] relationships: [{BUYER}] }}\n"
    )
    [finding] = left_out(choose(project, buys=["buyers.worked"]))
    assert "small does not hold countries" in finding.rule
    assert "add countries to small" in finding.suggestion
    assert "metrics.<dataset>.<metric>.rows" in finding.suggestion


def test_columns_says_where_a_worked_out_one_is_left_out(project: Path) -> None:
    worked_out(project, "buyers", "@aql countries.country", BUYER, LIVES)
    path = project / "semantic/shop.aml"
    path.write_text(
        path.read_text()
        + "Dataset shut { data_source_name: 'serve' models: [buys, buyers, countries] "
        f"relationships: [{BUYER}] }}\n"
    )
    models = columns(project, "buys")["models"]
    assert isinstance(models, list)
    [found] = [
        column
        for each in models
        for column in each["columns"]
        if column["column"] == "buyers.worked"
    ]
    assert found["left_out_in"] == ["shut"]


def test_notes_a_two_way_join_a_column_is_worked_out_over(project: Path) -> None:
    for lives, joins in (
        (LIVES, []),
        (
            LIVES.replace(", 'one_way'", ""),
            ["buyers.country_id > countries.country_id"],
        ),
    ):
        worked_out(project, "buyers", "@aql countries.country", BUYER, lives)
        notes = row_notes(choose(project, buyers=["buyers.worked"]))
        assert [note.code for note in notes] == [
            "metric_values.rows_two_way" for _ in joins
        ]
        assert all(join in note.rule for note, join in zip(notes, joins, strict=True))


@pytest.mark.parametrize("counts", [TO_PAYER, "| with_relationships('buys_to_payer')"])
def test_notes_the_metrics_that_set_a_join_for_themselves(
    project: Path, monkeypatch: pytest.MonkeyPatch, counts: str
) -> None:
    inactive = PAYER.replace("true", "false")
    shaped(project, BUYER, inactive, counts=counts)
    semantic = choose(project, buyers=["buyers.name"])
    answering(monkeypatch)
    assert check_root(semantic) == []
    [note] = row_notes(semantic)
    assert (note.code, note.field, note.value) == (
        "metric_values.rows_unused",
        "rows.buyers",
        "buyers.name",
    )
    assert "shop.buyer_count" in note.rule and "known_buyers" not in note.rule
    [own] = row_notes(choose_for(project, "shop.buyer_count", buyers=["buyers.name"]))
    assert own.field == "metrics.shop.buyer_count.rows.buyers"
    [models] = [columns(project, "buyers")["models"]]
    assert isinstance(models, list)
    assert models[0]["datasets"][0]["left_out_of_metrics"] == ["shop.buyer_count"]
    # A metric that takes the dataset's joins says nothing.
    assert row_notes(shaped(project, BUYER, inactive)) == []


def test_reads_the_joins_a_metric_sets_inside_what_it_adds_up(project: Path) -> None:
    pinned = f"(buyers.name {TO_PAYER})"
    joins = (BUYER, PAYER.replace("true", "false"))
    shaped(project, *joins)
    path = project / "semantic/shop.aml"
    text = path.read_text()
    field = f"dimension payer_name {{ model: buys definition: @aql {pinned} ;; }}"
    for metrics in (
        f"metric inside {{ definition: @aql sum(buys, {pinned}) ;; }}",
        f"{field} metric inside {{ definition: @aql max(buys.payer_name) ;; }}",
    ):
        path.write_text(text.rstrip()[:-1] + metrics + "\n}\n")
        notes = row_notes(choose(project, buys=["buyers.name"]))
        [rule] = [n.rule for n in notes if n.code == "metric_values.rows_unused"]
        assert "shop.inside" in rule


def test_notes_a_metrics_choice_for_rows_it_never_lists(project: Path) -> None:
    semantic = choose_for(project, "sales.order_count", lines=["lines.channel"])
    [note] = row_notes(semantic)
    assert (note.code, note.field, note.value) == (
        "metric_values.rows_unused",
        "metrics.sales.order_count.rows.lines",
        "lines",
    )
    assert "Choose columns for" in note.suggestion and "orders" in note.suggestion
    own = choose_for(project, "sales.line_count", lines=["lines.channel"])
    assert row_notes(own) == []
    # Nor does one it only filters by.
    path = project / "semantic/all.aml"
    path.write_text(
        path.read_text().replace(
            "count(orders.order_id) ;;",
            "count(orders.order_id) | where(lines.channel == 'web') ;;",
        )
    )
    [filtered] = row_notes(
        choose_for(project, "sales.order_count", lines=["lines.channel"])
    )
    assert filtered.value == "lines"
    # The things a distinct count counts are another model's rows.
    shaped(project, BUYER, LIVES)
    counted = choose_for(project, "shop.buyer_count", buyers=["buyers.name"])
    assert row_notes(counted) == []


def test_takes_a_hidden_field(project: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = project / "semantic/all.aml"
    path.write_text(
        path.read_text().replace(
            "dimension city { label", "dimension city { hidden: true label"
        )
    )
    assert "hidden: true" in path.read_text()
    answering(monkeypatch)
    assert check_root(choose(project, lines=["cities.city"])) == []


def test_notes_a_join_that_can_drop_a_row_and_fails_nothing(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    semantic = choose(
        project, lines=["products.title", "cities.city"], orders=["cities.city"]
    )
    answering(monkeypatch)
    [note] = row_notes(semantic)
    assert isinstance(note, Finding)
    assert (note.code, note.field, note.value) == (
        "metric_values.rows_two_way",
        "rows.lines",
        "cities.city",
    )
    assert "lines.order_id > orders.order_id (two-way)" in note.rule
    # It says what to check, and that a project may have nothing to change.
    assert "relationships tests pass" in note.suggestion
    assert "nothing has to change" in note.suggestion
    assert "'one_way' on that relationship, after checking" in note.suggestion
    monkeypatch.setattr("sys.argv", ["metric_values", str(semantic / "all.aml")])
    assert metric_values.main() == 0
    [printed] = map(json.loads, capsys.readouterr().out.splitlines())
    assert printed["severity"] == "warning"


def columns(project: Path, *words: str) -> dict[str, object]:
    with pytest.MonkeyPatch.context() as patch:
        patch.chdir(project)
        result = CliRunner().invoke(app, ["metric", "columns", *words, "--json"])
    answer: dict[str, object] = json.loads(result.stdout)
    assert result.exit_code == (0 if answer["ok"] else 1)
    return answer


def test_columns_lists_what_a_model_can_take(project: Path) -> None:
    choose(project, lines=["orders.order_number", "products.title"])
    answer = columns(project, "lines")
    models = answer["models"]
    assert isinstance(models, list)
    assert answer["key"] == "lines.line_id"
    assert answer["chosen"] == ["orders.order_number", "products.title"]
    assert {
        each["model"]: (way["joins"], way["keeps_rows"])
        for each in models
        for way in each["datasets"]
    } == {
        "lines": ([], True),
        "cities": (
            [
                "lines.order_id > orders.order_id (two-way)",
                "orders.city_id > cities.city_id",
            ],
            False,
        ),
        "orders": (["lines.order_id > orders.order_id (two-way)"], False),
        "products": (["lines.product_id > products.product_id"], True),
    }
    assert answer["not_possible"] == [
        {"model": "refunds", "reason": "rows_repeat"},
        {"model": "stores", "reason": "rows_unreachable"},
        {"model": "visits", "reason": "rows_unreachable"},
    ]
    assert {
        column["column"]: column["chosen"]
        for each in models
        for column in each["columns"]
        if column["chosen"] is not None
    } == {"orders.order_number": 1, "products.title": 2}


def test_columns_names_the_metrics_with_a_choice_of_their_own(project: Path) -> None:
    write(
        project,
        rows={"lines": ["lines.channel"]},
        metrics={
            "sales.line_count": {"rows": {"lines": ["products.title"]}},
            "sales.order_count": {"matures_after_days": 3},
        },
    )
    own = {"sales.line_count": ["products.title"]}
    answer = columns(project, "lines")
    assert (answer["chosen"], answer["chosen_by_metric"]) == (["lines.channel"], own)
    listed = columns(project)["models"]
    assert isinstance(listed, list)
    assert {
        each["model"]: each["chosen_by_metric"]
        for each in listed
        if each["chosen_by_metric"]
    } == {"lines": own}


def test_columns_says_what_a_reader_without_the_tag_gets(project: Path) -> None:
    (project / "access").mkdir()
    tag = {
        "description": "Names a person.",
        "applies_when": "The value names a person.",
        "examples": ["name"],
        "aggregates": "count_only",
    }
    (project / "access/policy_tags.yml").write_text(
        yaml.safe_dump(
            {
                "tags": {
                    "pii": {**tag, "mask": "sha256"},
                    "cost": {**tag, "mask": "null"},
                }
            }
        )
    )
    path = project / "semantic/all.aml"
    path.write_text(
        path.read_text()
        .replace("  dimension title", "  @tag('policy:pii')\n  dimension title")
        .replace(
            "  dimension order_number",
            "  @tag('policy:cost')\n  dimension order_number",
        )
    )
    models = columns(project, "lines")["models"]
    assert isinstance(models, list)
    gets = {
        column["column"]: column["without_the_tag"]
        for each in models
        for column in each["columns"]
    }
    assert gets["products.title"] == "hash"
    assert gets["orders.order_number"] == "left_out"
    assert gets["lines.channel"] == "shown"


def test_columns_names_every_model_and_refuses_another(project: Path) -> None:
    choose(project, orders=["orders.order_number"])
    listed = columns(project)["models"]
    assert isinstance(listed, list)
    assert {each["model"]: each["chosen"] for each in listed} == {
        "cities": None,
        "lines": None,
        "orders": ["orders.order_number"],
        "products": None,
        "refunds": None,
        "stores": None,
    }
    for model_name, code in (
        ("line", "metric_values.rows_unknown_model"),
        ("visits", "metric_values.rows_no_key"),
    ):
        refusals = columns(project, model_name)["refusals"]
        assert isinstance(refusals, list)
        [refusal] = refusals
        assert refusal["code"] == code
        assert refusal["value"] == model_name
        assert refusal["suggestion"]
