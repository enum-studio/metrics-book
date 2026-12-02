"""Published records for both warehouse dev builds: period budget rows, using
dlt's published types, or every type a project publishes, typed and empty."""

import argparse
import os
import tempfile
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
from dlt.common.destination import Destination
from dlt.common.schema.typing import TTableSchemaColumns

from metrics_book.record_publish import (
    published_period_types,
    published_types,
    record_source,
)


def _destination(warehouse: str, database: Path | None) -> Destination[Any, Any]:
    if warehouse == "duckdb":
        return dlt.destinations.duckdb(str(database))
    return dlt.destinations.postgres(credentials=os.environ["MB_DEV_WAREHOUSE_URL"])


def load_empty_records(
    warehouse: str, pipelines: Path, database: Path | None, project: Path
) -> None:
    """What the chain's records load makes before anyone publishes: each type
    the project publishes as an empty table, through the chain's own source."""
    with tempfile.TemporaryDirectory(prefix="mb_dev_records_") as directory:
        inputs = Path(directory)
        definitions = published_types(project)
        for name in definitions:
            (inputs / f"{name}.jsonl").touch()
        pipeline = dlt.pipeline(
            pipeline_name="records",
            destination=_destination(warehouse, database),
            dataset_name="raw_records",
            pipelines_dir=str(pipelines),
        )
        # No run-level format, as in the chain: it would override the empty
        # tables' insert_values hint.
        pipeline.run(
            record_source(
                inputs, definitions, period_types=published_period_types(project)
            )
        ).raise_on_failed_jobs()


def load_records(warehouse: str, pipelines: Path, database: Path | None) -> None:
    destination = _destination(warehouse, database)
    rows = [
        (
            "total",
            "number_of_orders",
            "2026-09-01",
            "2026-09-30",
            "month",
            None,
            None,
            "100.00",
        ),
        (
            "dk",
            "total_net_sales_excl_vat",
            "2026-09-01",
            "2026-09-30",
            "month",
            "country",
            "DK",
            "100.01",
        ),
        (
            "se",
            "total_net_sales_excl_vat",
            "2026-09-01",
            "2026-09-30",
            "month",
            "country",
            "SE",
            "200.02",
        ),
        (
            "quarter",
            "total_marketing_spend_excl_vat",
            "2028-01-01",
            "2028-03-31",
            "quarter",
            "channel",
            "paid_search",
            "900.01",
        ),
        (
            "leap",
            "number_of_orders",
            "2028-02-01",
            "2028-02-29",
            "month",
            None,
            None,
            "29.01",
        ),
    ]
    columns: TTableSchemaColumns = {
        "_record_id": {"data_type": "text"},
        "_attach_metric": {"data_type": "text"},
        "_period_start": {"data_type": "date"},
        "_period_end": {"data_type": "date"},
        "_grain": {"data_type": "text"},
        "_split_dimension": {"data_type": "text"},
        "_split_value": {"data_type": "text"},
        "value": {"data_type": "decimal", "precision": 38, "scale": 9},
    }
    records = [
        dict(
            zip(
                columns,
                (
                    record_id,
                    metric,
                    date.fromisoformat(start),
                    date.fromisoformat(end),
                    grain,
                    dimension,
                    member,
                    Decimal(value),
                ),
                strict=True,
            )
        )
        for record_id, metric, start, end, grain, dimension, member, value in rows
    ]
    pipeline = dlt.pipeline(
        pipeline_name="budget_records",
        destination=destination,
        dataset_name="raw_records",
        pipelines_dir=str(pipelines),
    )
    pipeline.run(
        dlt.resource(
            records, name="budget", columns=columns, write_disposition="replace"
        )
    ).raise_on_failed_jobs()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--warehouse", choices=("duckdb", "postgres"), required=True)
    parser.add_argument("--pipelines-dir", type=Path, required=True)
    parser.add_argument("--duckdb-path", type=Path)
    parser.add_argument(
        "--empty-for",
        type=Path,
        metavar="PROJECT",
        help="load every type PROJECT publishes, empty, instead of budget rows",
    )
    args = parser.parse_args()
    if args.warehouse == "duckdb" and args.duckdb_path is None:
        parser.error("--duckdb-path is required for duckdb")
    if args.empty_for is not None:
        load_empty_records(
            args.warehouse, args.pipelines_dir, args.duckdb_path, args.empty_for
        )
    else:
        load_records(args.warehouse, args.pipelines_dir, args.duckdb_path)


if __name__ == "__main__":
    main()
