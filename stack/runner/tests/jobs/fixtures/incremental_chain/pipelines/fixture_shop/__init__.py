"""The shop's order lines, from the rows.json the test writes beside this file."""

import json
from collections.abc import Iterator
from pathlib import Path

import dlt
from dlt.extract import DltResource


@dlt.source(name="fixture_shop")
def source() -> DltResource:
    @dlt.resource(name="order_lines", write_disposition="replace")
    def order_lines() -> Iterator[dict[str, str]]:
        yield from json.loads(Path(__file__).with_name("rows.json").read_text())

    return order_lines
