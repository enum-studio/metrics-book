"""Refuse a label a project does not declare, a malformed labels.yml, and a label
in a wrong place (docs/decisions/labels.md).

It runs on the whole project when labels.yml or any file that can hold a label
changes: a label removed from labels.yml can break a resource no one touched.
"""

import argparse
import difflib
import json
import sys
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.label_uses import DBT_FOLDER, TOP_LEVEL, label_uses
from metrics_book.project.labels import (
    FILE,
    NAME,
    TEXT_MAX,
    load_labels,
    shortened,
)

READS = (DBT_FOLDER, "semantic", "pipelines", "terms", *TOP_LEVEL)


def _finding(
    root: Path,
    relative: str,
    line: int,
    code: str,
    field: str,
    value: object,
    rule: str,
    suggestion: str,
) -> dict[str, object]:
    return {
        "file": str(root / relative),
        "line": line,
        "what": rule,
        "code": code,
        "field": field,
        "value": value,
        "rule": rule,
        "suggestion": suggestion,
    }


def suggestion_for(label: str, declared: list[str]) -> str:
    """The nearest declared label, or the labels.yml entry that would declare it."""
    near = difflib.get_close_matches(label, declared, n=1, cutoff=0.6)
    if near:
        return f"Use {near[0]}, the nearest declared label."
    name = label if isinstance(label, str) and NAME.fullmatch(label) else "<name>"
    return (
        f"Declare it in {FILE}: labels: {{{name}: {{description: ..., "
        "applies_when: ...}}}}, or remove it."
    )


def check_root(root: Path) -> list[dict[str, object]]:
    try:
        declared = load_labels(root)
    except ProjectError as error:
        return [
            _finding(
                root,
                FILE,
                0,
                codes.LABELS_INVALID,
                error.field or FILE,
                error.value,
                str(error),
                error.suggestion
                or "Give each label a description and applies_when under labels:.",
            )
        ]
    names = sorted(declared)
    found = label_uses(root)
    warnings = [
        _finding(
            root,
            FILE,
            0,
            codes.LABELS_INVALID,
            f"{FILE}:labels.{name}.{field}",
            written,
            f"{field} is at most {TEXT_MAX} characters; a longer one is shown "
            f"shortened, {shown} of {written} characters",
            f"Shorten labels.{name}.{field} by {written - TEXT_MAX} characters.",
        )
        | {"severity": "warning"}
        for name, field, shown, written in shortened(declared)
    ]
    findings = warnings + [
        _finding(
            root,
            each.file,
            each.line,
            codes.LABELS_MISPLACED,
            f"{each.file}:{each.field}",
            "labels",
            "Labels go on a whole resource, in the place its format names",
            each.suggestion,
        )
        for each in found.misplaced
    ]
    for use in found.uses:
        for label in use.labels:
            field = f"{use.file}:{use.field}"
            if not isinstance(label, str) or not NAME.fullmatch(label):
                findings.append(
                    _finding(
                        root,
                        use.file,
                        use.line,
                        codes.LABELS_INVALID,
                        field,
                        label if isinstance(label, str) else type(label).__name__,
                        f"{use.resource} has a label that is not a snake_case name "
                        "of 1 to 63 characters",
                        "Write the label as declared in labels.yml, like shopify; "
                        "in AML, @tag('label:shopify').",
                    )
                )
            elif label not in declared:
                findings.append(
                    _finding(
                        root,
                        use.file,
                        use.line,
                        codes.LABELS_UNDECLARED,
                        field,
                        label,
                        f"{use.resource} has the label {label}, which {FILE} does "
                        "not declare",
                        suggestion_for(label, names),
                    )
                )
    return findings


def is_label_input(path: Path) -> bool:
    root = project_root(path)
    if root is None or path == root:
        return False
    inside = path.relative_to(root)
    return inside.as_posix() in (FILE, "syncs.yml") or inside.parts[0] in READS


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
    return int(any(finding.get("severity") != "warning" for finding in findings))


register(
    Check(
        "labels",
        "project",
        words("{python} -m metrics_book.checks.labels {files}"),
        is_label_input,
    )
)


if __name__ == "__main__":
    sys.exit(main())
