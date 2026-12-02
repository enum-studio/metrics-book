"""Refuse definitions that the deployed project cannot read."""

import argparse
import json
import sys
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.definition_digest import (
    PATHS,
    definition_excluded,
    definition_selected,
)
from metrics_book.output import codes
from metrics_book.project.inputs import project_file_findings


def check_root(root: Path) -> list[dict[str, object]]:
    folders = set(PATHS["jobs_definition_files"]) - {"blocks"}
    findings = [
        finding
        for finding in project_file_findings(root)
        if str(finding["field"]).split("/")[0] in folders
        and not definition_excluded(str(finding["field"]))
    ]
    for folder in sorted(folders):
        if (root / folder).is_symlink():
            continue
        for path in sorted((root / folder).rglob("*")):
            relative = path.relative_to(root).as_posix()
            if definition_excluded(relative) or not (
                path.is_file() and not path.is_symlink()
            ):
                continue
            # mb init tracks empty folders with placeholders, never definitions.
            if (
                path.name == ".gitkeep"
                and not path.is_symlink()
                and path.stat().st_size == 0
            ):
                continue
            if not definition_selected(relative):
                location = (
                    "under pages/" if folder == "pages" else f"directly under {folder}/"
                )
                findings.append(
                    dict(
                        file=str(path),
                        line=0,
                        code=codes.PROJECT_DEFINITION_FILE,
                        field=relative,
                        value=relative,
                        rule=f"Definitions must be .yml files {location}",
                        suggestion=(
                            f"Move notes outside {folder}/; place definitions "
                            f"as .yml files {location}."
                        ),
                    )
                )
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args(argv).paths
    roots = dict.fromkeys(
        root for path in paths if (root := project_root(path.absolute())) is not None
    )
    findings = [finding for root in roots for finding in check_root(root)]
    for finding in findings:
        print(json.dumps(finding))
    return int(bool(findings))


register(
    Check(
        "definition_files",
        "project",
        words("{python} -m metrics_book.checks.definition_files {files}"),
        lambda path: project_root(path) is not None,
        required=True,
    )
)


if __name__ == "__main__":
    sys.exit(main())
