"""Loads the template's sample data into a dev warehouse, for dev_build.sh.

The postgres connection URL comes from MB_DEV_WAREHOUSE_URL rather than argv, so
the password stays out of the process list.
"""

import argparse
import importlib
import os
import sys
from pathlib import Path

import dlt
from dlt.common.destination import TLoaderFileFormat

SAMPLE_DATA = Path(__file__).resolve().parents[2] / "sample_data"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--warehouse", choices=("duckdb", "postgres"), required=True)
    parser.add_argument("--duckdb-path", type=Path, help="the file, for duckdb")
    parser.add_argument("--scale", type=float, required=True)
    parser.add_argument("--end-date", required=True, help="the last day, ISO")
    parser.add_argument("--pipelines-dir", type=Path, required=True)
    arguments = parser.parse_args()

    # The format the runner loads each warehouse from (docs/decisions/runner.md, "The
    # load child's memory"): jsonl takes half the CPU of insert_values on duckdb.
    file_format: TLoaderFileFormat
    destination: dlt.destinations.duckdb | dlt.destinations.postgres
    if arguments.warehouse == "duckdb":
        if arguments.duckdb_path is None:
            parser.error("--duckdb-path is required for duckdb")
        destination = dlt.destinations.duckdb(str(arguments.duckdb_path))
        file_format = "jsonl"
    else:
        url = os.environ.get("MB_DEV_WAREHOUSE_URL")
        if not url:
            parser.error("MB_DEV_WAREHOUSE_URL must name the postgres database")
        destination = dlt.destinations.postgres(credentials=url)
        file_format = "insert_values"

    # The template's sample data is copied into a project's pipelines/, not
    # installed as a package, so it is imported from beside the transform.
    sys.path.insert(0, str(SAMPLE_DATA))
    sample = importlib.import_module("sample_ecommerce")

    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination=destination,
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(arguments.pipelines_dir),
    )
    data = sample.source(seed=42, scale=arguments.scale, end_date=arguments.end_date)
    pipeline.run(data, loader_file_format=file_format).raise_on_failed_jobs()


if __name__ == "__main__":
    main()
