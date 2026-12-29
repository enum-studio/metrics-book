"""Loads the template's sample data into a DuckDB file, for dev_build.sh."""

import argparse
import importlib
import sys
from pathlib import Path

import dlt
from dlt.destinations.impl.duckdb.configuration import DuckDbCredentials

from metrics_book import duckdb_open

SAMPLE_DATA = Path(__file__).resolve().parents[2] / "sample_data"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--duckdb-path", type=Path, required=True)
    parser.add_argument("--scale", type=float, required=True)
    parser.add_argument("--end-date", required=True, help="the last day, ISO")
    parser.add_argument("--pipelines-dir", type=Path, required=True)
    arguments = parser.parse_args()

    # The template's sample data is copied into a project's pipelines/, not
    # installed as a package, so it is imported from beside the transform.
    sys.path.insert(0, str(SAMPLE_DATA))
    sample = importlib.import_module("sample_ecommerce")

    credentials = DuckDbCredentials(str(arguments.duckdb_path))
    credentials.global_config = dict(duckdb_open.OPTIONS)
    # Resolved, so dlt fills nothing in from the environment.
    credentials.resolve()
    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination=dlt.destinations.duckdb(credentials),
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(arguments.pipelines_dir),
    )
    data = sample.source(seed=42, scale=arguments.scale, end_date=arguments.end_date)
    # The format the runner loads DuckDB from (docs/decisions/runner.md, "The load
    # child's memory"): jsonl takes half the CPU of insert_values.
    pipeline.run(data, loader_file_format="jsonl").raise_on_failed_jobs()


if __name__ == "__main__":
    main()
