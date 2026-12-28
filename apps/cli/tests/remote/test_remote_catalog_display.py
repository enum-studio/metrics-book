import copy
import json
from collections.abc import Callable

import pytest
from typer.main import get_command
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import REFUSAL_CODES
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.catalog_display import (
    dataset_text,
    metric_text,
    search_text,
    term_text,
)
from metrics_book.remote.contracts import validate_response
from metrics_book.remote.results import remote_result

STAMP: JsonObject = {"git_sha": "abc123", "synced_at": "2026-10-27T12:00:00Z"}
FRESHNESS: JsonObject = {
    "run_id": "12345678-1234-4123-8123-123456789abc",
    "published_at": "2026-10-27T11:00:00Z",
}
ANCHOR: JsonObject = {
    "kind": "metric",
    "id": "metric:sales.revenue",
    "name": "revenue",
    "summary": "Net sales.",
    "aliases": ["Turnover"],
    "from_template": True,
}
METRIC: JsonObject = {
    "id": "metric:sales.revenue",
    "name": "revenue",
    "label": "Revenue",
    "summary": "Net sales.",
    "question": "Track sales",
    "definition": "Net sales. Also called turnover.",
    "formula": "Sum net amounts. One order per row.",
    "aql": "sum(orders.net) * 1.000",
    "dataset": "sales",
    "format": "0.00",
    "owner": None,
    "tags": ["domain:sales"],
    "built_from": {"anchors": [{**ANCHOR, "label": "Net sales"}], "truncated": False},
    "used_by": {"anchors": [], "truncated": False},
    "mentions": {"anchors": [], "truncated": False},
    "mentioned_by": {"anchors": [], "truncated": False},
    "related_terms": [ANCHOR],
    "reports": [ANCHOR],
    "lineage_summary": {"marts": [ANCHOR], "root_columns": [ANCHOR], "truncated": True},
    "freshness": FRESHNESS,
    "from_template": True,
    "catalog": STAMP,
}
DATASET: JsonObject = {
    "id": "dataset:sales",
    "name": "sales",
    "label": None,
    "description": "Sales models",
    "tags": ["domain:sales"],
    "models": [
        {
            **ANCHOR,
            "kind": "model",
            "label": None,
            "fields": [
                {
                    "name": "customer_id",
                    "type": None,
                    "label": None,
                    "hidden": True,
                    "primary_key": False,
                },
            ],
        }
    ],
    "relationships": [
        {
            "from": {"model": "orders", "field": "customer_id"},
            "to": {"model": "customers", "field": "id"},
            "cardinality": "many_to_one",
            "active": False,
            "direction": "one_way",
        }
    ],
    "dimensions": [ANCHOR],
    "metrics": [ANCHOR],
    "marts": [
        {"id": "dbt_model:orders", "name": "orders", "freshness": FRESHNESS},
        {"id": "dbt_model:customers", "name": "customers", "freshness": None},
    ],
    "truncated": True,
    "from_template": False,
    "catalog": STAMP,
}
TERM: JsonObject = {
    "id": "term:cohort",
    "kind": "term",
    "name": "Cohort",
    "label": None,
    "summary": "Customer cohort",
    "definition": "Customers by first month.",
    "aliases": ["Customer cohort"],
    "related_metrics": [ANCHOR],
    "from_template": False,
    "catalog": STAMP,
}


def test_search_preview_preserves_complete_wire_data() -> None:
    data: JsonObject = {
        "anchors": [{**ANCHOR, "score": 1.125}],
        "mode": "words",
        "notice": "Embeddings unavailable.",
        "truncated": True,
    }
    validate_response("search", 200, data)
    before = copy.deepcopy(data)
    text = search_text(data)
    for cell in (
        "mode=words",
        "Embeddings unavailable.",
        "metric:sales.revenue",
        "revenue",
        "Net sales.",
        "true",
        "Truncated",
    ):
        assert cell in text
    result = remote_result(data, status_code=200)
    assert result.details["data"] == before == data
    assert search_text({"anchors": [], "mode": "hybrid", "truncated": False}) == (
        "Search mode=hybrid\nNo results."
    )


def test_search_shows_what_carries_a_name_and_what_it_could_not_search() -> None:
    found: JsonObject = {
        **ANCHOR,
        "kind": "entity",
        "id": "entity:partners/P-1",
        "name": "Harbour Club",
        "summary": "Partner",
        "score": 3,
    }
    text = search_text(
        {
            "anchors": [found],
            "mode": "words",
            "unsearched": ["Order", "Customer"],
            "truncated": False,
        }
    )
    assert "Not searched by name: Order, Customer" in text
    assert "entity:partners/P-1" in text
    assert "Harbour Club" in text


def test_a_dataset_shows_what_tells_its_fields_apart() -> None:
    dataset = copy.deepcopy(DATASET)
    metric, dimension = (
        {
            "kind": kind,
            "id": f"{kind}:sales.one",
            "name": "one",
            "summary": "One.",
            "aliases": [],
            "from_template": False,
        }
        for kind in ("metric", "dimension")
    )
    dataset.update(
        metrics=[
            metric | {"use_instead": "[Two](/catalog/metrics/sales/two) adds VAT."},
            metric,
        ],
        dimensions=[dimension | {"details": "Null in a shop."}],
    )

    lines = dataset_text(dataset).splitlines()

    plain = "  metric | metric:sales.one | one | One. | false"
    assert f"{plain} | use_instead=[Two](/catalog/metrics/sales/two) adds VAT." in lines
    assert plain in lines
    assert (
        "  dimension | dimension:sales.one | one | One. | false | "
        "details=Null in a shop."
    ) in lines


def test_null_fields_and_empty_sections_are_explicit() -> None:
    metric = copy.deepcopy(METRIC)
    metric.update(label=None, summary=None, related_terms=[], reports=[])
    metric["lineage_summary"] = {"marts": [], "root_columns": [], "truncated": False}
    dataset = copy.deepcopy(DATASET)
    dataset.update(
        label=None,
        models=[],
        relationships=[],
        metrics=[],
        dimensions=[],
        marts=[],
    )
    term = copy.deepcopy(TERM)
    term.update(label=None, summary=None, related_metrics=[], domain="sales.orders")
    validate_response("get_metric", 200, metric)
    validate_response("get_dataset", 200, dataset)
    validate_response("get_term", 200, term)

    metric_output = metric_text(metric)
    dataset_output = dataset_text(dataset)
    term_output = term_text(term)

    assert "Owner: unknown" in metric_output
    assert "Label: none" in metric_output and "Summary: none" in metric_output
    assert "Related terms:\n  none" in metric_output
    assert "Reports:\n  none" in metric_output
    assert "Marts:\n  none" in metric_output
    assert "Root columns:\n  none" in metric_output
    assert "Label: none" in dataset_output
    for header in ("Models", "Relationships", "Metrics", "Dimensions", "Marts"):
        assert f"{header}:\n  none" in dataset_output
    assert "Label: none" in term_output and "Summary: none" in term_output
    assert "Domain: sales.orders" in term_output
    # An older deployment answers without it.
    del term["domain"]
    assert "Domain" not in term_text(term)
    assert "Related metrics:\n  none" in term_output


@pytest.mark.parametrize(
    ("operation", "render", "data", "cells"),
    [
        (
            "get_metric",
            metric_text,
            METRIC,
            [
                "Owner: unknown",
                "Question: Track sales",
                "Definition: Net sales. Also called turnover.",
                "Formula: Sum net amounts. One order per row.",
                "AQL: sum(orders.net)",
                "Related terms:",
                "Reports:",
                "Root columns:",
                "Truncated",
                "1.000",
                "0.00",
                "Freshness:",
                "abc123",
                "2026-10-27T12:00:00Z",
            ],
        ),
        (
            "get_dataset",
            dataset_text,
            DATASET,
            [
                "Sales models",
                "Models:",
                "customer_id",
                "hidden=true",
                "type=none",
                "label=none",
                "orders.customer_id",
                "customers.id",
                "many_to_one",
                "active=false",
                "direction=one_way",
                "Metrics:",
                "Dimensions:",
                "Truncated",
                "Freshness: unknown",
                "2026-10-27T11:00:00Z",
            ],
        ),
        (
            "get_term",
            term_text,
            TERM,
            [
                "Customer cohort",
                "Customers by first month.",
                "Related metrics:",
                "metric:sales.revenue",
                "From template: false",
                "abc123",
            ],
        ),
    ],
)
def test_details_render_sections_without_mutating_payload(
    operation: str,
    render: Callable[[JsonValue], str],
    data: JsonObject,
    cells: list[str],
) -> None:
    validate_response(operation, 200, data)
    before = json.dumps(data)
    text = render(data)
    assert all(cell in text for cell in cells)
    assert json.dumps(data) == before
    assert render(data) == text


@pytest.mark.parametrize("name", ["search", "metric", "dataset", "term"])
def test_help_has_example_and_remote_refusal_codes(name: str) -> None:
    result = CliRunner().invoke(app, [name, "--help"], terminal_width=120)
    assert result.exit_code == 0
    assert "Example:" in result.output and "--url" in result.output
    assert "--json" in result.output and "Exit codes:" in result.output
    assert set(codes.REMOTE_CODES) <= set(REFUSAL_CODES[name])
    assert "--dry-run" not in result.output
    if name == "search":
        search = get_command(app).commands[name]
        option = next(
            parameter
            for parameter in search.params
            if parameter.name == "include_templates"
        )
        assert option.help == "Include library templates even when project items match."


@pytest.mark.parametrize(
    ("render", "data"),
    [(search_text, []), (metric_text, None), (dataset_text, []), (term_text, None)],
)
def test_display_refuses_data_outside_the_packaged_contract(
    render: Callable[[JsonValue], str], data: JsonValue
) -> None:
    with pytest.raises(RefusalError) as error:
        render(data)
    assert error.value.refusals[0].code == codes.REMOTE_PROTOCOL


def test_metric_documents_precede_aql_in_order() -> None:
    text = metric_text(METRIC)
    positions = [
        text.index(label + ":")
        for label in ("Definition", "Question", "Formula", "AQL")
    ]
    assert positions == sorted(positions)


@pytest.mark.parametrize(
    "link", ["[Net sales](/catalog/metrics/sales/revenue)", "[[revenue]]"]
)
def test_metric_links_render_labels_and_dependency_lists(link: str) -> None:
    metric = copy.deepcopy(METRIC)
    metric["formula"] = f"Sum {link}."
    text = metric_text(metric)
    assert "Sum Net sales (revenue)." in text
    assert "Net sales (revenue)" in text.split("Built from:", 1)[1]
    assert "Built from:" in text and "Used by:\n  none" in text
    assert "Mentions:\n  none" in text and "Mentioned by:\n  none" in text
