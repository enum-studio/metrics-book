"""`rows` in metric_values.yml: the columns of the rows behind a number."""

import json
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from subprocess import CompletedProcess

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks import metric_values
from metrics_book.checks.metric_values import Finding, check_root, row_notes
from metrics_book.cli import app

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
}
"""
)


@pytest.fixture
def project(tmp_path: Path, repo_root: Path) -> Path:
    shutil.copy(repo_root / "examples/ecommerce/stack.yml", tmp_path)
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/all.aml").write_text(AML)
    return tmp_path


def choose(project: Path, **rows: object) -> Path:
    semantic = project / "semantic"
    (semantic / "metric_values.yml").write_text(yaml.safe_dump({"rows": rows}))
    return semantic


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
    findings = check_root(choose(project, lines=columns))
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
    assert "one_way" in note.suggestion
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
