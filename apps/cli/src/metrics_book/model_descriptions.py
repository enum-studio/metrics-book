"""python -m metrics_book.model_descriptions PATH...

Warns about each mart and intermediate model in the properties files named whose
description says only what one row is: one JSON finding line with
`"severity": "warning"` each, which mb check lifts into its findings and which
never fails the check. A staging model is its source, renamed, so its grain is
enough. The template: docs/standards/sql.md; what else is missing: mb quality.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path

import yaml

from metrics_book.dbt_rules.projects import dbt_project_of
from metrics_book.dbt_rules.rules import model_layer
from metrics_book.model_folder_readmes import shown
from metrics_book.output import codes
from metrics_book.quality.model_text import says_only_the_grain

LAYERS = ("marts", "intermediate")


def _described(path: Path) -> list[tuple[str, str, int]]:
    """Each model of a properties file: its name, description and line."""
    try:
        text = path.read_text(encoding="utf-8")
        document = yaml.safe_load(text)
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        return []  # dbt_rules and yamllint report a file that cannot be read.
    models = document.get("models") if isinstance(document, dict) else None
    lines = [line.strip() for line in text.splitlines()]
    found = []
    for model in models if isinstance(models, list) else []:
        if not isinstance(model, dict):
            continue
        name, description = model.get("name"), model.get("description")
        if not isinstance(name, str) or not isinstance(description, str):
            continue
        line = next(
            (n for n, each in enumerate(lines, 1) if each == f"- name: {name}"), 0
        )
        found.append((name, description, line))
    return found


def findings(paths: Sequence[Path]) -> list[dict[str, object]]:
    found: list[dict[str, object]] = []
    for path in paths:
        if (
            dbt_project_of(path) is None
            or path.suffix not in {".yml", ".yaml"}
            or model_layer(path.resolve().parts) not in LAYERS
        ):
            continue
        for name, description, line in _described(path):
            # A doc block's text is in another file.
            if "{{" in description or not says_only_the_grain(description):
                continue
            found.append(
                dict(
                    file=shown(path),
                    line=line,
                    what=f"{name}'s description says only what one row is",
                    code=codes.MODEL_DESCRIPTION_ONLY_GRAIN,
                    field=f"{name}.description",
                    value=description.strip()[:200],
                    rule="A mart or intermediate model says what it is for and how "
                    "it is worked out, not only its grain",
                    suggestion="Add **Purpose:** and **How it is worked out:** to "
                    "the description; a mart also says **Leaves out:** and "
                    "**Known limits:** (docs/standards/sql.md)",
                    severity="warning",
                )
            )
    return found


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.model_descriptions", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    for finding in findings(parser.parse_args(argv).paths):
        print(json.dumps(finding))
    return 0


if __name__ == "__main__":
    sys.exit(main())
