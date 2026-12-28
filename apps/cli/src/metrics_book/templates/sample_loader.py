"""python -m metrics_book.templates.sample_loader: load a project's sample data.

Runs the dlt source `sample_ecommerce` that mb templates install put in a project's
pipelines/ into a DuckDB file, as the schema `raw_sample_ecommerce` the template's
dbt project reads. The dbt rules call it to build a project's models, and the
dlt it runs with is the one the runner pins (a test holds the two together).
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import argparse
import importlib
import sys
from collections.abc import Sequence
from pathlib import Path

import dlt
from dlt.destinations.impl.duckdb.configuration import DuckDbCredentials

from metrics_book import duckdb_open

SOURCE = "sample_ecommerce"
DATASET = "raw_sample_ecommerce"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.templates.sample_loader", description=__doc__
    )
    parser.add_argument(
        "--source-root",
        type=Path,
        required=True,
        help="the folder holding the sample_ecommerce package: pipelines/",
    )
    parser.add_argument("--duckdb-path", type=Path, required=True)
    parser.add_argument("--scale", type=float, required=True)
    parser.add_argument("--end-date", required=True, help="the last day, ISO")
    parser.add_argument(
        "--pipelines-dir", type=Path, required=True, help="where dlt keeps its state"
    )
    arguments = parser.parse_args(argv)

    # The source is copied into pipelines/, not installed as a package, so it is
    # imported from the folder that holds it.
    sys.path.insert(0, str(arguments.source_root.resolve()))
    sample = importlib.import_module(SOURCE)

    credentials = DuckDbCredentials(str(arguments.duckdb_path))
    credentials.global_config = dict(duckdb_open.OPTIONS)
    # Resolved, so dlt fills nothing in from the environment.
    credentials.resolve()
    destination = dlt.destinations.duckdb(credentials)
    pipeline = dlt.pipeline(
        pipeline_name=SOURCE,
        destination=destination,
        dataset_name=DATASET,
        pipelines_dir=str(arguments.pipelines_dir),
    )
    data = sample.source(seed=42, scale=arguments.scale, end_date=arguments.end_date)
    pipeline.run(data).raise_on_failed_jobs()
    return 0


if __name__ == "__main__":
    sys.exit(main())
