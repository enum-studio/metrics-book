"""A refusal of apps/<name>.yml says what to write, and what it says is accepted."""

import json
import re
from collections.abc import Iterator
from importlib import resources
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator

from metrics_book.project import describe, schema_errors

SCHEMA = json.loads(
    (resources.files("metrics_book") / "schemas" / "app.schema.json").read_text()
)


def suggestions(node: object, at: str = "") -> Iterator[tuple[str, dict[str, Any]]]:
    if isinstance(node, dict):
        if isinstance(node.get("suggestion"), str):
            yield at, node
        for key, value in node.items():
            yield from suggestions(value, f"{at}/{key}")


def example(words: str) -> object:
    """The value a suggestion shows: a flow list or mapping, or the word after like."""
    shown = re.search(r"(?:like|as) (\{.*\}|\[[^\]]*\]|\"[^\"]*\"|[^ ,]+)", words)
    assert shown, words
    return yaml.safe_load(shown[1].removesuffix("."))


@pytest.mark.parametrize(
    ("at", "node"),
    [
        (at, node)
        for at, node in suggestions(SCHEMA)
        # It names the key with its value, not a value alone.
        if at != "/properties/contract"
    ],
)
def test_every_value_a_suggestion_shows_is_accepted(
    at: str, node: dict[str, Any]
) -> None:
    validator = Draft202012Validator({**node, "$defs": SCHEMA["$defs"]})
    shown = example(node["suggestion"])
    assert not list(validator.iter_errors(shown)), (at, shown)


def test_a_metric_written_as_a_mapping_says_how_to_write_it() -> None:
    document = {
        "label": "Purchasing",
        "owner": "supply@example.com",
        "contract": "trial-1",
        "origin": "https://purchasing.example.com",
        "permissions": {"see_orders": {"label": "See orders"}},
        "screens": {
            "orders": {"label": "Orders", "path": "/", "permission": "see_orders"}
        },
        "reads": {
            "sales": {
                "permission": "see_orders",
                "metrics": [{"dataset": "sales", "metric": "net_sales"}],
            }
        },
    }
    said = [describe(error) for error in schema_errors(document, "app")]
    assert said == [
        "reads.sales.metrics[0]: must be text; Write dataset.metric, like "
        "sales.net_sales, or a metric's name alone."
    ]
