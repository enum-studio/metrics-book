"""python -m metrics_book.brand PATH...

Checks the brand of the project each PATH sits in, once however many of its files
changed: prints one line for each refusal, `field: value breaks rule (code); fix`,
and exits 1 if there is any. A warning, such as icons drawn from a wide logo, is
a JSON finding line with `"severity": "warning"`: mb check lifts it into its
findings, and it never fails the check. A PATH outside a project, like the core's
own default assets, is skipped: a test holds those to the same rules.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.brand import BrandError
from metrics_book.brand.assets import project_of
from metrics_book.brand.check import check_brand
from metrics_book.brand.edit import drawn, load, rail
from metrics_book.brand.icons import icon_warnings
from metrics_book.brand.material import warnings as material_warnings
from metrics_book.brand.stamp_fonts import main as check_fonts
from metrics_book.output.result import sentence, warning
from metrics_book.palettes.resolve import PALETTES_FOLDER, resolve_project
from metrics_book.project import ProjectError
from metrics_book.semantic_roots import REPORT_SUFFIX


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.brand", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    paths: list[Path] = parser.parse_args(argv).paths
    reports = [
        str(path)
        for path in paths
        if path.suffix == REPORT_SUFFIX and (path.exists() or path.is_symlink())
    ]
    failed = bool(check_fonts(reports)) if reports else False
    for root in dict.fromkeys(root for path in paths if (root := project_of(path))):
        try:
            brand = load(root)
            colours = drawn(brand)
            sidebar = rail(brand)
        except ProjectError as error:
            print(error)
            return 1
        except BrandError as error:
            for refusal in error.refusals:
                print(sentence(refusal))
            return 1
        for check in check_brand(brand.settings, brand.files, colours):
            if not check.passed:
                failed = True
                print(sentence(check.refusal()))
        for refusal in sidebar.refusals():
            failed = True
            print(sentence(refusal))
        for refusal in sidebar.warnings():
            print(json.dumps(warning(refusal)))
        for wide in icon_warnings(brand.files):
            refusal = wide.refusal()
            where = {"file": wide.field, "line": 0, "what": sentence(refusal)}
            print(json.dumps(where | asdict(refusal) | {"severity": "warning"}))
        # ink-muted lives in the project's palette file: its own, or one it writes
        # that `extends` the core palette it names.
        palette = f"{PALETTES_FOLDER}/{resolve_project(root)[0]}.yml"
        for finding in material_warnings(brand.settings, brand.colours):
            refusal = finding.refusal
            where = {"file": palette, "line": 0, "what": finding.what}
            print(json.dumps(where | asdict(refusal) | {"severity": "warning"}))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
