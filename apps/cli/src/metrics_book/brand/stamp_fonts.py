"""python -m metrics_book.brand.stamp_fonts [--write] REPORT...

Reports each report whose font block is not its project's typeface, and with --write
writes it. A report that sits in a template, with no stack.yml, takes the default."""

import argparse
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.brand import DEFAULTS
from metrics_book.brand.assets import safe_write
from metrics_book.brand.fonts import PINS, stamp
from metrics_book.palettes.reports import project_of
from metrics_book.project import STACK_FILE, load_project


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.brand.stamp_fonts", description=__doc__
    )
    parser.add_argument("--write", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    stale = False
    for path in arguments.paths:
        if (root := project_of(path)) is None:
            continue
        has_stack = (root / STACK_FILE).is_file()
        brand = load_project(root).stack.brand if has_stack else {}
        font = brand.get("font", DEFAULTS["font"])
        text = path.read_text()
        stamped = stamp(text, font) if font in PINS else None
        if stamped is None or stamped == text:
            continue
        if arguments.write:
            safe_write(root, path, stamped.encode())
        else:
            print(f"{path}: its font block is not {font}'s; run mb fmt")
            stale = True
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main())
