"""The rule that every north star and driver metric has a golden query
(docs/decisions/semantic.md, "The checks"). It reads the golden queries through
`read_golden`, the reader the template's own check proves them with."""

import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.semantic_roots import GOLDEN_FOLDER
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import (
    TIERS,
    Problem,
    tags_of,
    template_tag_of,
)
from metrics_book.template_semantics.tree import read_document

ROW = {"type": "array", "items": {"type": ["string", "null"]}}
GOLDEN_SCHEMA = {
    "type": "array",
    "items": {
        "required": ["question", "dataset", "aql", "expected"],
        "additionalProperties": False,
        "properties": {
            **{k: {"type": "string"} for k in ("question", "dataset", "aql")},
            "expected": {"type": "array", "items": ROW},
            "tolerance": {"type": "number", "minimum": 0},
        },
    },
}


def read_golden(root: Path) -> tuple[list[dict[str, Any]], list[tuple[Path, str]]]:
    """The golden queries under root, sorted by file, and each error with the path
    of the file it is in."""
    entries: list[dict[str, Any]] = []
    problems: list[tuple[Path, str]] = []
    for path in sorted((root / GOLDEN_FOLDER).glob("*.yml")):
        shown = path.relative_to(root).as_posix()
        document, found = read_document(path, GOLDEN_SCHEMA, shown)
        problems += [(path, error) for error in found]
        if not found:
            entries += [{**entry, "file": shown} for entry in document]
    return entries, problems


ROLES = {tier: tier.replace("_", " ") for tier in TIERS[:2]}  # north star, driver
MEASURES = re.compile(r"\bmeasures\s*\{([^{}]*)\}")
WORD = re.compile(r"\w+")
RULE = "every north star and driver metric has a golden query"


def error_detail(path: Path, root: Path, error: str) -> str:
    """An error of read_document without the file name it starts with."""
    return error.removeprefix(f"{path.relative_to(root).as_posix()}: ")


def error_field(path: Path, root: Path, error: str) -> str:
    """The JSON path an error of read_document names, or yaml for a file that does
    not parse or read."""
    rest = error_detail(path, root, error)
    return rest.split(": ", 1)[0] if rest.startswith("$") else "yaml"


def check_golden(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """A problem for each north star or driver metric that no golden query in root
    asks for. A template's metrics are checked in the core's template root, where
    its golden queries live, and not in a project, which never receives them; a
    project's own metrics are always checked. A hidden metric is left out."""
    entries, unread = read_golden(root)
    if unread:
        return [
            Problem(
                path,
                1,
                f"{error}; {RULE}",
                "golden_file_unreadable",
                error_field(path, root, error),
                error,
                RULE,
                f"Fix {path.relative_to(root).as_posix()} so that it reads: "
                f"{error_detail(path, root, error)}",
            )
            for path, error in unread
        ]
    asked = {
        name
        for entry in entries
        for measures in MEASURES.findall(str(entry["aql"]))
        for name in WORD.findall(measures)
    }
    installed = template_tag_of(root)
    in_template_root = installed(root / GOLDEN_FOLDER) is not None
    found = []
    for block in blocks:
        for metric in block.fields:
            role = next((t for t in tags_of(metric, "tier:") if t in ROLES), None)
            if (
                metric.kind != "metric"
                or role is None
                or metric.hidden
                or metric.name in asked
                or (installed(metric.path) and not in_template_root)
            ):
                continue
            own = f"{GOLDEN_FOLDER}/{metric.owner}.yml"
            held = [e["file"] for e in entries if e["dataset"] == metric.owner]
            target = own if own in held or not held else held[0]
            where = f"{root.name}/{target}"
            suggestion = f"Add a golden query that asks for {metric.name} to {where}"
            found.append(
                Problem(
                    metric.path,
                    metric.start_line,
                    f"metric {metric.name}: the {ROLES[role]} metric has no golden "
                    f"query; {RULE}; {suggestion}",
                    "golden_query_missing",
                    "tags",
                    f"tier:{role}",
                    RULE,
                    suggestion,
                )
            )
    return sorted(found, key=lambda problem: (problem.path, problem.line))
