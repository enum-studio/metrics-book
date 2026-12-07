"""python -m metrics_book.brand.stamp_fonts [--write] REPORT...

Reports each report whose font block does not load its project's typefaces, every
pinned face the look names, and with --write writes it. A report that sits in a
template, with no stack.yml, takes the default. A block that loads the project's
`font` but not the look's other faces, as every block did before the look named
them, is a warning: it draws nothing wrong until the report reads those faces."""

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.brand.assets import safe_write
from metrics_book.brand.fonts import stamp
from metrics_book.brand.tokens import pinned_faces
from metrics_book.output import codes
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
        faces = pinned_faces(brand)
        text = path.read_text()
        stamped = stamp(text, faces) if faces else None
        if stamped is None or stamped == text:
            continue
        if arguments.write:
            safe_write(root, path, stamped.encode())
        elif len(faces) > 1 and stamp(text, faces[0]) == text:
            what = f"its font block loads {faces[0]} but not {', '.join(faces[1:])}"
            finding = {
                "file": str(path),
                "line": 0,
                "what": f"{what}; run mb fmt",
                "code": codes.BRAND_FONT_BLOCK_FACES,
                "field": "font-block",
                "value": faces[0],
                "rule": "the font block loads every pinned face the look names",
                "suggestion": "mb fmt",
                "severity": "warning",
            }
            print(json.dumps(finding))
        else:
            print(f"{path}: its font block is not {', '.join(faces)}'s; run mb fmt")
            stale = True
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main())
