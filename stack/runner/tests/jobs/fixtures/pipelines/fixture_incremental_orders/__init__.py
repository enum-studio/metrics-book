import dlt
from dlt.extract import DltResource


@dlt.source(name="fixture_incremental_orders")
def source() -> DltResource:
    return dlt.resource(
        [{"order_id": "o1"}, {"order_id": "o2"}],
        name="orders",
        write_disposition="append",
        primary_key="order_id",
        incremental=dlt.sources.incremental("order_id"),
    )
