"""A table may be kept behind a View table button on screen: `screen`."""

import json
from importlib.resources import files
from typing import Any

from jsonschema import Draft202012Validator


def errors(block: dict[str, Any]) -> list[str]:
    schema = json.loads(
        files("metrics_book").joinpath("schemas/page.schema.json").read_text()
    )
    validator = Draft202012Validator(
        {"$ref": "#/$defs/table", "$defs": schema["$defs"]}
    )
    return [error.message for error in validator.iter_errors(block)]


TABLE: dict[str, Any] = {"rows": "orders.market", "columns": ["orders.channel"]}


def test_a_table_may_be_collapsed_or_open_on_screen() -> None:
    assert errors({**TABLE, "screen": "collapsed"}) == []
    assert errors({**TABLE, "screen": "open"}) == []
    assert errors(TABLE) == []


def test_a_table_refuses_any_other_screen_value() -> None:
    assert errors({**TABLE, "screen": "hidden"}) != []
    assert errors({**TABLE, "screen": True}) != []
