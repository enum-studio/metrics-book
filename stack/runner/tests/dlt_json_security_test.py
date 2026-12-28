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

# What dlt imports for `DLT_USE_JSON=orjson`: a fork of it since 1.34.
LIBRARY = "meteorjson"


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
    (tmp_path / f"{LIBRARY}.py").write_text("")

    child = subprocess.run(
        [
            sys.executable,
            "-c",
            f"import {LIBRARY}, {module}\n"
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


def test_the_guard_refuses_where_dlt_picked_orjson_before_it(tmp_path: Path) -> None:
    (tmp_path / f"{LIBRARY}.py").write_text("")

    child = subprocess.run(
        [sys.executable, "-c", "import dlt\nimport metrics_book.dlt_json"],
        env={**os.environ, "PYTHONPATH": str(tmp_path), "DLT_USE_JSON": "orjson"},
        capture_output=True,
        text=True,
        check=False,
    )

    assert child.returncode == 1
    assert "ImportError: dlt was imported before metrics_book.dlt_json" in child.stderr


def imported_modules(tree: ast.AST) -> Iterator[str]:
    """What a module imports when it runs, so not under `if TYPE_CHECKING`."""
    for node in ast.iter_child_nodes(tree):
        if isinstance(node, ast.Import):
            yield from (name.name for name in node.names)
        elif isinstance(node, ast.ImportFrom):
            yield node.module or ""
        elif not (isinstance(node, ast.If) and "TYPE_CHECKING" in ast.dump(node.test)):
            yield from imported_modules(node)


def test_every_module_picks_the_json_library_before_it_imports_dlt() -> None:
    unguarded = []
    for package in (metrics_book, metrics_book_runner):
        for path in Path(package.__path__[0]).rglob("*.py"):
            names = list(imported_modules(ast.parse(path.read_text())))
            if path.stem != "dlt_json" and not guard_comes_first(names):
                unguarded.append(path.name)
    assert unguarded == []


def guard_comes_first(names: list[str]) -> bool:
    """Whether no import of dlt stands before the guard, in the file's order."""
    guard = "metrics_book.dlt_json"
    before = names[: names.index(guard)] if guard in names else names
    return not any(name.split(".")[0] == "dlt" for name in before)


def test_a_guard_behind_an_import_of_dlt_does_not_count() -> None:
    late = "import dlt\nimport metrics_book.dlt_json"
    assert not guard_comes_first(list(imported_modules(ast.parse(late))))
