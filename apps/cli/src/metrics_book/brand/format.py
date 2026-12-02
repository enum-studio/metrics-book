"""python -m metrics_book.brand.format [--check] FILE...

Writes each brand SVG of a project as its checked tree, the form `mb check`
requires, so a file an agent or a person put in `brand/` by hand carries no
comment, declaration or CDATA section. With --check nothing is written and the
exit code is 1 when a file would change. A file the SVG checks refuse is left as it
is and reported, and a FILE outside a project is skipped.
"""

import argparse
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.brand import BrandError
from metrics_book.brand.assets import project_of, read_plain, safe_write
from metrics_book.brand.svg import check_svg, clean_svg
from metrics_book.output.result import sentence


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.brand.format", description=__doc__
    )
    parser.add_argument("--check", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    failed = False
    for path in arguments.paths:
        if (root := project_of(path)) is None:
            continue
        field = f"brand/{path.name}"
        try:
            data = read_plain(path, field)
            if refusals := check_svg(field, data):
                for refusal in refusals:
                    print(sentence(refusal))
                failed = True
            elif (cleaned := clean_svg(data)) != data:
                if arguments.check:
                    print(f"{field}: not in its checked form; run mb fmt")
                    failed = True
                else:
                    safe_write(root, path, cleaned)
        except BrandError as error:
            for refusal in error.refusals:
                print(sentence(refusal))
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
