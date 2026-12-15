"""dlt reads and writes JSON with simplejson, never orjson, whose releases have
open memory-safety advisories (docs/decisions/dependencies.md)."""

import ast
import os
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest

import metrics_book
import metrics_book_runner


@pytest.mark.parametrize(
    "module",
    [
        "metrics_book_runner.jobs.load",
        "metrics_book_runner.sync_destination",
        "metrics_book.templates.sample_loader",
    ],
)
def test_dlt_uses_simplejson_where_orjson_is_installed(
    module: str, tmp_path: Path
) -> None:
    # What `uv tool install metrics-book` or a project's own package brings back.
    (tmp_path / "orjson.py").write_text("")

    child = subprocess.run(
        [
            sys.executable,
            "-c",
            f"import orjson, {module}\n"
            "from dlt.common.json import json\n"
            "import os\n"
            "print(json._impl_name, os.environ['DLT_USE_JSON'])",
        ],
        env={**os.environ, "PYTHONPATH": str(tmp_path), "DLT_USE_JSON": "orjson"},
        capture_output=True,
        text=True,
        check=False,
    )

    # The variable is put back: a lane refuses a variable its policy does not name.
    assert child.stdout == "simplejson orjson\n", child.stderr


def imported_modules(tree: ast.AST) -> Iterator[str]:
    """What a module imports when it runs, so not under `if TYPE_CHECKING`."""
    for node in ast.iter_child_nodes(tree):
        if isinstance(node, ast.Import):
            yield from (name.name for name in node.names)
        elif isinstance(node, ast.ImportFrom):
            yield node.module or ""
        elif not (isinstance(node, ast.If) and "TYPE_CHECKING" in ast.dump(node.test)):
            yield from imported_modules(node)


def test_every_module_that_imports_dlt_picks_its_json_library() -> None:
    unguarded = []
    for package in (metrics_book, metrics_book_runner):
        for path in Path(package.__path__[0]).rglob("*.py"):
            names = set(imported_modules(ast.parse(path.read_text())))
            uses_dlt = any(name.split(".")[0] == "dlt" for name in names)
            guarded = path.stem == "dlt_json" or "metrics_book.dlt_json" in names
            if uses_dlt and not guarded:
                unguarded.append(path.name)
    assert unguarded == []
