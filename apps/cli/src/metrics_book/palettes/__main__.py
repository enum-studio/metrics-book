"""python -m metrics_book.palettes [--write] [--json] PATH...

Checks the palette of each project that owns a PATH (its stack.yml, a palettes/ file,
or a report) against the rules, and every report of that project for a palette block
that is missing, doubled or stale and for colours outside it. Prints one line for
each finding, `file:line: what to fix`, or with --json one JSON object a line
(metrics_book.checks.findings), and exits 1 if there is any. With --write it writes
the block into the reports first and prints only what it cannot fix.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

from metrics_book.checks.findings import render_finding
from metrics_book.palettes import Finding, Palette, reports, rules
from metrics_book.palettes.resolve import PaletteError, palette_file, resolve_project


def check_project(root: Path, *, write: bool) -> list[Finding]:
    try:
        name, palette = resolve_project(root)
    except PaletteError as error:
        return [Finding(str(error), error.refusal, error.file)]
    file = str(palette_file(name, root))
    found = [replace(finding, file=file) for finding in rules.check(palette)]
    return found + [
        finding
        for report in reports.reports_of(root)
        for finding in _report(report, name, palette, write)
    ]


def _report(path: Path, name: str, palette: Palette, write: bool) -> list[Finding]:
    text = path.read_text()
    if write:
        stamped = reports.stamp(text, name, palette)
        if stamped is not None and stamped != text:
            path.write_text(stamped)
            text = stamped
    return [
        replace(finding, file=str(path))
        for finding in reports.problems(text, name, palette)
    ]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.palettes", description=__doc__
    )
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--json", action="store_true", help="One JSON object a line.")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)

    roots = dict.fromkeys(
        root for path in arguments.paths if (root := reports.project_of(path))
    )
    findings = [
        finding
        for root in roots
        for finding in check_project(root, write=arguments.write)
    ]
    for finding in findings:
        print(
            json.dumps(finding.to_json())
            if arguments.json
            else render_finding(finding.to_json())
        )
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
