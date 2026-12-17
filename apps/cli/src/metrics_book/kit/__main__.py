"""python -m metrics_book.kit [--json] PATH...

Checks each PATH that is a report, a custom block (`blocks/*.js`) or a page against the
kit's file checks (metrics_book.kit.checks). Prints one line for each finding,
`file:line: what; try suggestion`, or with --json one JSON object a line
(metrics_book.checks.findings), and exits 1 if any finding refuses. A file that
is not UTF-8 refuses (kit.file.encoding): the kit cannot read it. A stale kit
variant and kit rules added after the project format was released warn with
`"severity": "warning"` and leave the exit at 0. mb check reports every finding.
A PATH that is neither is skipped.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from functools import cache
from pathlib import Path

from metrics_book.brand import Settings
from metrics_book.checks.findings import render_finding
from metrics_book.kit.checks import check_file
from metrics_book.kit.files import is_kit_input
from metrics_book.palettes.reports import project_of
from metrics_book.project import STACK_FILE, ProjectError, load_project


@cache
def _brand(root: Path) -> Settings | None:
    """The brand settings of the project at root, or None for a template or a
    project that cannot be read: its own check says why."""
    if not (root / STACK_FILE).is_file():
        return None
    try:
        return load_project(root).stack.brand
    except ProjectError:
        return None


def _settings(path: Path) -> Settings | None:
    root = project_of(path)
    return None if root is None else _brand(root.resolve())


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.kit", description=__doc__
    )
    parser.add_argument("--json", action="store_true", help="One JSON object a line.")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    findings = [
        finding
        for path in dict.fromkeys(arguments.paths)
        if path.is_file() and is_kit_input(path)
        for finding in check_file(path, str(path), _settings(path), project_check=True)
    ]
    for finding in findings:
        print(
            json.dumps(finding.to_json())
            if arguments.json
            else render_finding(finding.to_json())
        )
    return 1 if any(not finding.warning for finding in findings) else 0


if __name__ == "__main__":
    sys.exit(main())
