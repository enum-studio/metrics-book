"""A statement may write its amounts short: the page schema offers only `short`."""

import json
from importlib.resources import files
from typing import Any

from jsonschema import Draft202012Validator


def errors(block: dict[str, Any]) -> list[str]:
    schema = json.loads(
        files("metrics_book").joinpath("schemas/page.schema.json").read_text()
    )
    validator = Draft202012Validator(
        {"$ref": "#/$defs/profit_and_loss", "$defs": schema["$defs"]}
    )
    return [error.message for error in validator.iter_errors(block)]


def test_a_statement_may_write_its_amounts_short() -> None:
    assert errors({"lines": ["net_sales"], "amounts": "short"}) == []
    assert errors({"lines": ["net_sales"]}) == []


def test_a_statement_refuses_any_other_way_of_writing_amounts() -> None:
    assert errors({"lines": ["net_sales"], "amounts": "long"}) != []
    assert errors({"lines": ["net_sales"], "amounts": True}) != []
