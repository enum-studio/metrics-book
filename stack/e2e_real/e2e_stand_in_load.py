"""dlt's child of the runner, with the stand-in's DuckDB file for BigQuery."""

import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from metrics_book_runner.jobs import load

FILE = "cloud.duckdb"


def main(folder: Path, argv: list[str]) -> None:
    import dlt

    def destination(held_bytes: int = 0) -> Any:
        return dlt.destinations.duckdb(str(folder / FILE))

    warehouse = SimpleNamespace(
        refuse_moved_raw=lambda *_, **__: None,
        dlt_destination=destination,
        dlt_loader_file_format="jsonl",
    )
    load.load_warehouse = lambda config: warehouse  # type: ignore[assignment,return-value]
    if "--feeds-input" in argv:
        from metrics_book_runner import feed_load

        feed_load.load_warehouse = load.load_warehouse
    load.main(argv)


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2:])
