"""`python -m metrics_book.quality <project> --output <dir> --sha <commit>`.

Writes `quality.json` into the directory, beside the page catalog the project
build writes. The manifest is the one `dbt parse` left in the project's
`transform/target/manifest.json` (the jobs image build runs it); without one,
dbt parses the project, as `mb check` does.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.output.refusal import RefusalError
from metrics_book.quality.build import FILE, manifest_for, quality_json

MANIFEST = "transform/target/manifest.json"


def write_quality_json(root: Path, output: Path, *, build_sha: str | None) -> Path:
    """Write the document for the project at root; the path of the file."""
    manifest_path = root / MANIFEST
    manifest = (
        json.loads(manifest_path.read_text())
        if manifest_path.is_file()
        else manifest_for(root)
    )
    target = output / FILE
    target.write_text(quality_json(root, manifest, build_sha=build_sha))
    return target


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--sha", default=None, help="the commit the build is of")
    arguments = parser.parse_args(argv)
    try:
        write_quality_json(arguments.root, arguments.output, build_sha=arguments.sha)
    except RefusalError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
