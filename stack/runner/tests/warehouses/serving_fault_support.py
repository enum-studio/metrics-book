import os
import signal
import sys
from pathlib import Path

from metrics_book_runner.warehouses import duckdb as module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

PUBLISH_MANIFEST = {
    "metadata": {"project_name": "acme"},
    "nodes": {
        "model.acme.fct_orders": {
            "resource_type": "model",
            "package_name": "acme",
            "alias": "fct_orders",
            "fqn": ["acme", "marts", "fct_orders"],
            "config": {"materialized": "external"},
        }
    },
}


def main() -> None:
    marts, config, operation, run, point = sys.argv[1:]
    warehouse = DuckdbWarehouse(
        build_path=Path(marts).parent / "build.duckdb",
        marts=Path(marts),
        anfra_config=Path(config),
    )
    replace = os.replace
    write_sources = module.write_data_sources
    write_served = DuckdbWarehouse._write_served

    def die() -> None:
        os.kill(os.getpid(), signal.SIGKILL)

    def rename(
        source: Path | str, destination: Path | str, **kwargs: int | None
    ) -> None:
        name = os.path.basename(os.fspath(destination))
        if point == "before_serve_rename" and name == f"serve-{run}.duckdb":
            die()
        if point == "before_manifest_rename" and name == "data_sources.yml":
            die()
        replace(source, destination, **kwargs)
        if point == "after_history_rename" and name == "served.json":
            die()
        if point == "after_manifest_rename" and name == "data_sources.yml":
            die()

    def sources(out_dir: Path, source: dict[str, object]) -> None:
        if point == "before_manifest_write":
            die()
        write_sources(out_dir, source)

    def history(
        self: DuckdbWarehouse, runs: list[str], *, empty_run: str | None = None
    ) -> None:
        if point == "before_write_served":
            die()
        write_served(self, runs, empty_run=empty_run)

    def retention(self: DuckdbWarehouse, kept: set[str | None]) -> None:
        die()

    if point == "before_retention":
        DuckdbWarehouse._retention = retention
    if point == "random":
        print("ready", flush=True)
    os.replace = rename
    module.write_data_sources = sources
    DuckdbWarehouse._write_served = history
    if operation == "rollback":
        warehouse.rollback()
    else:
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    if point == "random":
        # The killer may arrive after the switch finished; wait to be killed.
        signal.pause()
    raise AssertionError("fault point did not stop the switching process")


if __name__ == "__main__":
    main()
