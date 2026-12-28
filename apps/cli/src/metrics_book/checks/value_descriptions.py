"""Check what a categorical value means: `meta.value_descriptions` on a dbt
column and `value_descriptions` in semantic/metric_values.yml. Files alone, no
dbt run: the policy tag rule, which needs column lineage, is in policy_tags."""

import argparse
import json
import sys
from collections.abc import Iterator
from difflib import get_close_matches
from pathlib import Path

from metrics_book.checks.policy_tags import _line_under, project_of
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import STACK_FILE, ProjectError
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.policy_tags import dbt_columns
from metrics_book.project.value_descriptions import (
    KEY,
    MAX_LENGTH,
    collisions,
    meta_value_descriptions,
    problems,
    usable,
)
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.links import BRACKET_LINK, holds_metric_address
from metrics_book.semantic_rules.tagged_fields import TaggedFields
from metrics_book.semantic_rules.value_descriptions import inherited, inherited_raw

Finding = dict[str, object]
METRIC_VALUES = "semantic/metric_values.yml"
TYPES = ("text", "truefalse")


def _finding(
    root: Path,
    file: str,
    line: int | None,
    code: str,
    what: str,
    field: str,
    value: object,
    rule: str,
    suggestion: str,
) -> Finding:
    return {
        "file": str(root / file),
        "line": line or None,
        "what": what,
        "code": code,
        "field": field,
        "value": value,
        "rule": rule,
        "suggestion": suggestion,
    }


def _shape(
    root: Path, file: str, line: int | None, where: str, declared: object
) -> Iterator[Finding]:
    for value, said in usable(declared).items():
        if holds_metric_address(said) or BRACKET_LINK.search(said):
            yield _finding(
                root,
                file,
                line,
                codes.VALUE_DESCRIPTIONS_LINK,
                f"{where} links a metric in the description of {value!r}",
                f"{file}:{where}.{value}",
                value,
                "A value's description is plain text, so no link is drawn. A reader "
                "who may not see the metric does not get the text.",
                "Name the metric in words.",
            ) | {"severity": "warning"}
    for key, kind, reason in problems(declared):
        text = kind == "text"
        unquoted = kind == "unquoted"
        yield _finding(
            root,
            file,
            line,
            codes.VALUE_DESCRIPTIONS_UNQUOTED_KEY
            if unquoted
            else codes.VALUE_DESCRIPTIONS_TEXT
            if text
            else codes.VALUE_DESCRIPTIONS_SHAPE,
            f"{where} has a value description that cannot be used: {reason}",
            f"{file}:{where}" + (f".{key}" if key != "" else ""),
            key if isinstance(key, str) else repr(key),
            f"{reason}. Keys are stored values and each text is one or two "
            f"sentences of at most {MAX_LENGTH} characters.",
            "Write the key in quotes, as the stored value is spelled."
            if unquoted
            else 'Write `value_descriptions: {stored_value: "What it means."}`.',
        )


def findings(root: Path) -> Iterator[Finding]:
    columns = dbt_columns(root)[0]
    for column in columns:
        declared = meta_value_descriptions(column.meta)
        if declared is None:
            continue
        yield from _shape(
            root, column.file, column.line, f"{column.owner}.{column.name}", declared
        )
    semantic = root / "semantic"
    try:
        blocks = read_repo(semantic) if semantic.is_dir() else ()
    except AmlReadError:
        return  # The semantic check refuses an AML file it cannot read.
    fields = TaggedFields((), columns, blocks, lambda _column: set())
    for block in blocks:
        for field in block.fields:
            if field.kind != "dimension":
                continue
            raw = inherited_raw(block, field.name, fields)
            if raw is None:
                continue
            name = f"{block.name}.{field.name}"
            file = (
                str(field.path.relative_to(root))
                if field.path.is_absolute()
                else str(field.path)
            )
            if (field.type or "text").lower() not in TYPES:
                yield _finding(
                    root,
                    file,
                    field.start_line,
                    codes.VALUE_DESCRIPTIONS_NOT_TEXT,
                    f"{name} is a {field.type} dimension over {raw[2]}, which "
                    "describes values",
                    name,
                    raw[2],
                    "Only a text or true/false dimension has descriptions.",
                    f"Remove meta.value_descriptions from {raw[2]}, or read the "
                    "column as text.",
                )
            for first, second in collisions(raw[0], raw[1]):
                yield _finding(
                    root,
                    file,
                    field.start_line,
                    codes.VALUE_DESCRIPTIONS_KEY_COLLISION,
                    f"{name} stores {first!r} and {second!r} as one value",
                    name,
                    f"{first} / {second}",
                    "Keys that read the same after the dimension's lower, upper "
                    "or trim need one description.",
                    f"Keep one of them in {raw[2]}, or give both the same text.",
                )
    path = root / METRIC_VALUES
    values = read_metric_values(semantic)
    own = values.get(KEY)
    if not isinstance(own, dict):
        return
    text = path.read_text()
    dimensions = {
        f"{block.name}.{field.name}": (block, field)
        for block in blocks
        for field in block.fields
        if field.kind == "dimension"
    }
    for name, declared in sorted(own.items()):
        line = _line_under(text, KEY, name)
        where = f"{KEY}.{name}"
        if name not in dimensions:
            yield _finding(
                root,
                METRIC_VALUES,
                line,
                codes.VALUE_DESCRIPTIONS_UNKNOWN_FIELD,
                f"{where} names no dimension",
                f"{METRIC_VALUES}:{where}",
                name,
                "Descriptions are for an existing dimension, as model.field",
                ", ".join(get_close_matches(name, sorted(dimensions), n=3))
                or f"Remove {where}",
            )
            continue
        block, field = dimensions[name]
        yield from _shape(root, METRIC_VALUES, line, where, declared)
        if field.hidden:
            yield _finding(
                root,
                METRIC_VALUES,
                line,
                codes.VALUE_DESCRIPTIONS_HIDDEN,
                f"{name} is a hidden dimension: its values never show",
                f"{METRIC_VALUES}:{where}",
                name,
                "A hidden dimension has no value list to describe.",
                f"Remove {where}, or show the dimension.",
            )
        if (field.type or "text").lower() not in TYPES:
            yield _finding(
                root,
                METRIC_VALUES,
                line,
                codes.VALUE_DESCRIPTIONS_NOT_TEXT,
                f"{name} is a {field.type} dimension and holds no categories",
                f"{METRIC_VALUES}:{where}",
                name,
                "Only the values of a text or true/false dimension have descriptions.",
                f"Remove {where}.",
            )
        taken = inherited(block, field.name, fields)
        if taken is not None:
            yield _finding(
                root,
                METRIC_VALUES,
                line,
                codes.VALUE_DESCRIPTIONS_TWO_SOURCES,
                f"{name} passes {taken[1]} through, which already describes its values",
                f"{METRIC_VALUES}:{where}",
                name,
                "A value is described once: a dimension that passes a dbt column "
                "through reads that column's meta.value_descriptions.",
                f"Remove {where}, or add its values to {taken[1]} in the dbt YAML.",
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    refused = False
    for root in dict.fromkeys(
        root
        for path in parser.parse_args().paths
        if (root := project_of(path.absolute()))
    ):
        try:
            for finding in findings(root):
                print(json.dumps(finding))
                refused |= finding.get("severity") != "warning"
        except (ProjectError, OSError, ValueError) as error:
            print(
                json.dumps(
                    _finding(
                        root,
                        STACK_FILE,
                        None,
                        codes.PROJECT_UNUSABLE,
                        str(error),
                        "project",
                        str(root),
                        str(error),
                        "Fix the project file named by the rule.",
                    )
                )
            )
            refused = True
    sys.stdout.flush()
    return int(refused)


register(
    Check(
        "value_descriptions",
        "project",
        words("{python} -m metrics_book.checks.value_descriptions {files}"),
        lambda path: project_of(path) is not None,
    )
)

if __name__ == "__main__":
    raise SystemExit(main())
