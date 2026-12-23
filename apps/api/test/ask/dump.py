"""Prints a project's built page catalog and semantic nodes as JSON.

The Ask AI harness reads a project through the same two builders the product
does: `mb build`'s page catalog and the runner's semantic loader. It needs no
warehouse and reads no data.
"""

import dataclasses
import json
import sys
from pathlib import Path

from metrics_book.page_catalog import page_catalog_json
from metrics_book_runner.catalog.semantic import read_semantic


def main() -> None:
    root = Path(sys.argv[1]).resolve()
    nodes = [dataclasses.asdict(node) for node in read_semantic(root).nodes.values()]
    catalog = json.loads(page_catalog_json(root))
    json.dump({"catalog": catalog, "nodes": nodes}, sys.stdout, default=list)


if __name__ == "__main__":
    main()
