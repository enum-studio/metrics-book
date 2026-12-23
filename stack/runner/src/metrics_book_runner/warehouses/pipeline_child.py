"""Run the pinned dbt or dlt entrypoint with the provider correlation installed."""

import os
import runpy
import sys
from collections.abc import Sequence
from pathlib import Path

ENGINE = "MB_WAREHOUSE_PIPELINE_ENGINE"
IDENTITY = "MB_WAREHOUSE_PIPELINE_ID"
BYTE_CAP = "MB_WAREHOUSE_PIPELINE_BYTE_CAP"
PROJECT = "MB_WAREHOUSE_PIPELINE_PROJECT"
LOCATION = "MB_WAREHOUSE_PIPELINE_LOCATION"


LOAD_MODULE = "metrics_book_runner.jobs.load"
SELECT_SCRIPT = str(Path(__file__).parents[1] / "dbt_select.py")


def monitored_command(argv: Sequence[str]) -> list[str]:
    if list(argv[:4]) == [sys.executable, "-m", LOAD_MODULE, "--child"]:
        entrypoint, args = "dlt", argv[3:]
    elif argv and argv[0] == str(Path(sys.executable).with_name("dbt")):
        entrypoint, args = "dbt", argv[1:]
    elif list(argv[:3]) == [sys.executable, "-I", SELECT_SCRIPT]:
        entrypoint, args = "dbt_select", argv[3:]
    else:
        raise RuntimeError("warehouse_pipeline_unknown_entrypoint")
    return [sys.executable, "-I", "-m", __name__, entrypoint, *args]


def main() -> None:
    entrypoint, *args = sys.argv[1:]
    engine = os.environ[ENGINE]
    if engine == "bigquery":
        from metrics_book_runner.warehouses.bigquery_pipeline import (
            install_child as install_bigquery,
        )

        install_bigquery(
            os.environ[IDENTITY],
            int(os.environ[BYTE_CAP]),
            os.environ[PROJECT],
            os.environ[LOCATION],
        )
    elif engine == "snowflake":
        from metrics_book_runner.warehouses.snowflake_pipeline import (
            install_child as install_snowflake,
        )

        install_snowflake(os.environ[IDENTITY])
    else:
        raise RuntimeError("warehouse_pipeline_unknown_provider")
    if entrypoint == "dlt" and args[:1] == ["--child"]:
        sys.argv = [LOAD_MODULE, *args]
        runpy.run_module(LOAD_MODULE, run_name="__main__")
    elif entrypoint == "dbt":
        executable = str(Path(sys.executable).with_name("dbt"))
        sys.argv = [executable, *args]
        runpy.run_path(executable, run_name="__main__")
    elif entrypoint == "dbt_select":
        sys.argv = [SELECT_SCRIPT, *args]
        runpy.run_path(SELECT_SCRIPT, run_name="__main__")
    else:
        raise RuntimeError("warehouse_pipeline_unknown_entrypoint")


if __name__ == "__main__":
    main()
