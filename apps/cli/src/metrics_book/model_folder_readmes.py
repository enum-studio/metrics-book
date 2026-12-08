"""python -m metrics_book.model_folder_readmes PATH...

Warns about each dbt model folder, of the project each PATH sits in, that has
no README.md, or a README.md the catalog cannot use: one JSON finding line
with `"severity": "warning"` each, which mb check lifts into its findings and
which never fails the check. A folder counts when it holds a model at any
depth; a PATH names the folder it sits in and every folder above it, so a
light run looks only at the folders the change touched and `mb check --all`
at every one. The convention: metrics_book.project.model_folders.
"""

import argparse
import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path, PurePosixPath

from metrics_book.dbt_rules.projects import dbt_project_of
from metrics_book.output import codes
from metrics_book.project.model_folders import (
    README,
    ReadmeError,
    folders_of,
    model_files,
    model_paths,
    read_readme,
)


def shown(path: Path) -> str:
    """The path from the working folder, as mb check names files."""
    relative = os.path.relpath(path)
    return relative if not relative.startswith("..") else str(path)


def findings(paths: Sequence[Path]) -> list[dict[str, object]]:
    found: list[dict[str, object]] = []
    seen: set[tuple[Path, str]] = set()
    held: dict[Path, set[str]] = {}
    tops: dict[Path, list[str]] = {}
    for path in paths:
        transform = dbt_project_of(path)
        if transform is None:
            continue
        if transform not in held:
            held[transform] = set(folders_of(model_files(transform)))
            tops[transform] = model_paths(transform)
        relative = PurePosixPath(
            Path(os.path.abspath(path)).relative_to(transform).as_posix()
        )
        for folder in folders_of([relative.as_posix()]):
            if (transform, folder) in seen or folder not in held[transform]:
                continue
            if not any(
                folder == top or folder.startswith(f"{top}/") for top in tops[transform]
            ):
                continue
            seen.add((transform, folder))
            readme = transform / folder / README
            where = f"transform/{folder}"
            try:
                text = read_readme(transform, folder)
            except ReadmeError as error:
                found.append(
                    dict(
                        file=shown(readme),
                        line=0,
                        what=f"{where}/{README} cannot be used: {error}",
                        code=codes.MODEL_FOLDER_README_UNUSABLE,
                        field=README,
                        value=str(error),
                        rule=(
                            "A described folder's name holds only letters, "
                            "digits, '_', '-' and '.'"
                            if error.folder_name
                            else "A folder's README.md is a regular UTF-8 file, "
                            "not a link, under 32 KiB"
                        ),
                        suggestion=(
                            f"Rename {where} to letters, digits, '_', '-' "
                            "and '.', and update what refers to its models"
                            if error.folder_name
                            else f"Replace {where}/{README} with a short "
                            "plain Markdown file"
                        ),
                        severity="warning",
                    )
                )
                continue
            if text is None:
                found.append(
                    dict(
                        file=shown(readme),
                        line=0,
                        what=f"{where} has no {README}",
                        code=codes.MODEL_FOLDER_NO_README,
                        field=README,
                        value=where,
                        rule="Every dbt model folder describes itself in a README.md",
                        suggestion=f"Add {where}/{README}: a heading, then one "
                        "paragraph on what the folder holds and what reads it",
                        severity="warning",
                    )
                )
    return found


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.model_folder_readmes", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    for finding in findings(parser.parse_args(argv).paths):
        print(json.dumps(finding))
    return 0


if __name__ == "__main__":
    sys.exit(main())
