"""python -m metrics_book.brand.stamp_fonts [--write] REPORT...

Reports each report whose font block does not load its project's typefaces, every
pinned face the look names and each of the project's own font files, with `--mb-font`
the text role's family, and with --write writes it. A report that sits in a template,
with no stack.yml, takes the default. Any block whose markers parse but whose lines
differ is a warning with `mb fmt` as its suggestion, never a failure: the report
draws its faces in a fallback until mb fmt (design kit, K2). A block that loads the
project's `font` but not the look's other faces, or its pinned faces but not the own
files, as the blocks the core wrote before did, says which faces it lacks."""

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.brand import BrandError
from metrics_book.brand.assets import project_files, safe_write
from metrics_book.brand.fonts import stamp
from metrics_book.brand.tokens import family, own_fonts, pinned_faces, text_font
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
    for path in arguments.paths:
        if (root := project_of(path)) is None:
            continue
        has_stack = (root / STACK_FILE).is_file()
        brand = load_project(root).stack.brand if has_stack else {}
        try:
            own = own_fonts(brand, project_files(root)) if has_stack else []
            font = family(text_font(brand))
        except BrandError:
            # The brand's own check says why its files or a family are refused.
            continue
        faces = pinned_faces(brand)
        text = path.read_text()
        stamped = stamp(text, faces, own, font) if faces else None
        if stamped is None or stamped == text:
            continue
        if arguments.write:
            safe_write(root, path, stamped.encode())
            continue
        # The blocks the core wrote before: the `font` alone, then every pin.
        single, pinned = stamp(text, faces[0]), stamp(text, faces)
        if text in (single, pinned):
            missing = [", ".join(faces[1:])] if text == single and faces[1:] else []
            families = dict.fromkeys(face.family.strip('"') for face in own)
            missing += [f"the own files of {', '.join(families)}"] if own else []
            missing = missing or [f"--mb-font as {font}"]
            what = f"its font block loads {faces[0]} but not {' or '.join(missing)}"
        else:
            what = f"its font block is not the look's: {', '.join(faces)}"
        finding = {
            "file": str(path),
            "line": 0,
            "what": f"{what}; run mb fmt",
            "code": codes.BRAND_FONT_BLOCK_FACES,
            "field": "font-block",
            "value": faces[0],
            "rule": "the font block loads every face the look names",
            "suggestion": "mb fmt",
            "severity": "warning",
        }
        print(json.dumps(finding))
    return 0


if __name__ == "__main__":
    sys.exit(main())
