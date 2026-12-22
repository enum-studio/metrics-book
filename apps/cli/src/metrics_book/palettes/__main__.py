"""python -m metrics_book.palettes [--write] [--json] PATH...

Checks the palette of each project that owns a PATH (its stack.yml, a palettes/ file,
or a report) against the rules, and every report of that project for a palette block
that is missing, doubled or stale and for colours outside it. Prints one line for
each finding, `file:line: what to fix`, or with --json one JSON object a line
(metrics_book.checks.findings), and exits 1 if there is any. With --write it writes
the blocks into the reports first, palette, look and kit, and prints only what it
cannot fix.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

from metrics_book.brand import BrandError, tokens
from metrics_book.brand.assets import project_files
from metrics_book.brand.look import check_look, drawn_modes, modes_of
from metrics_book.checks.findings import render_finding
from metrics_book.palettes import Finding, Palette, reports, rules
from metrics_book.palettes.resolve import (
    PaletteError,
    palette_file,
    resolve_project,
    with_modes,
)
from metrics_book.project import STACK_FILE, ProjectError, load_project, parse_stack


def check_project(root: Path, *, write: bool) -> list[Finding]:
    try:
        name, palette = resolve_project(root)
        # The rules hold in every mode the screen draws: a dark rail's under light
        # only too. Reports offer the project's modes alone.
        settings = _settings(root)
        drawn = with_modes(palette, name, root, drawn_modes(settings))
    except PaletteError as error:
        return [Finding(str(error), error.refusal, error.file)]
    file = str(palette_file(name, root))
    found = [
        replace(finding, file=file)
        for finding in [
            *rules.check(drawn),
            *rules.warnings(drawn),
            *rules.rail_warnings(drawn, settings),
        ]
    ]
    look = _look_block(root, name)
    return found + [
        finding
        for report in reports.reports_of(root)
        for finding in _report(report, name, palette, write, look)
    ]


def _settings(root: Path) -> dict[str, object]:
    """The project's brand settings; none for a template or with no stack.yml. Read
    from stack.yml alone, as resolve_project does, so an unrelated invalid file never
    changes which modes are drawn."""
    stack = root / STACK_FILE
    if not stack.is_file():
        return {}
    return dict(
        parse_stack(
            stack.read_text(),
            allow_missing_search=(root / "access/anonymous.yml").exists(),
        ).brand
    )


def _look_block(root: Path, name: str) -> str | None:
    """The look block the project's reports hold, from its brand settings; a template,
    with no stack.yml, takes the defaults. None when the brand cannot be read: its
    own check says why. The look's own rules run first: a value they refuse, such as
    a radius that is text, never reaches the CSS."""
    try:
        if not (root / STACK_FILE).is_file():
            return tokens.block(name, {}, modes_of({}))
        settings = load_project(root).stack.brand
        if not all(check.passed for check in check_look(settings, project_files(root))):
            return None
        return tokens.block(name, settings, modes_of(settings))
    except (ProjectError, BrandError):
        return None


def _report(
    path: Path, name: str, palette: Palette, write: bool, look: str | None
) -> list[Finding]:
    try:
        text = path.read_bytes().decode("utf-8")
    except UnicodeDecodeError:
        # The kit's check refuses it as kit.file.encoding; nothing here can read it.
        return []
    if write:
        stamped = reports.stamp(text, name, palette, look, kit=True)
        if stamped is not None and stamped != text:
            path.write_text(stamped)
            text = stamped
    return [
        replace(finding, file=str(path))
        for finding in reports.problems(text, name, palette, look, kit=True)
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
    return 1 if any(not finding.warning for finding in findings) else 0


if __name__ == "__main__":
    sys.exit(main())
