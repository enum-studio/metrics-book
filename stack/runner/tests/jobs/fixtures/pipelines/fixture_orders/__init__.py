"""The pipeline the chain tests load first: one resource of two orders."""

from collections.abc import Iterator

import dlt
from dlt.extract import DltResource


@dlt.source(name="fixture_orders")
def source() -> DltResource:
    @dlt.resource(name="orders", write_disposition="replace")
    def orders() -> Iterator[dict[str, str]]:
        yield from ({"order_id": "o1"}, {"order_id": "o2"})

    return orders
