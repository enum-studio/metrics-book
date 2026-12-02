"""Load the optional project performance budgets."""

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from jsonschema.exceptions import best_match

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project import (
    ProjectError,
    check_names_once,
    describe,
    parse_yaml,
    schema_errors,
)

Measure = Literal[
    "transform_wall_ms",
    "query_p95_ms",
    "step_peak_rss_bytes",
    "embedding_month_micro_usd",
]

FILE = "perf/budgets.yml"
MAXIMUM_FILE_BYTES = 256 * 1024


class BudgetError(ProjectError):
    def __init__(self, message: str, refusal: Refusal) -> None:
        super().__init__(message)
        self.refusal = refusal


@dataclass(frozen=True)
class Budget:
    name: str
    measure: Measure
    maximum: int
    selector: str | None
    template: str | None = None


@dataclass(frozen=True)
class Budgets:
    entries: tuple[Budget, ...]


def load_budgets(root: Path) -> Budgets:
    """Read and validate perf/budgets.yml when the project has configured it."""
    path = root / FILE
    if not path.is_file():
        return Budgets(())
    size = path.stat().st_size
    if size > MAXIMUM_FILE_BYTES:
        raise _invalid(
            FILE,
            size,
            f"file is {size} bytes; the limit is {MAXIMUM_FILE_BYTES} bytes",
            "remove content until it is at most 256 KiB",
        )
    try:
        text = path.read_text(encoding="utf-8", newline="")
    except UnicodeDecodeError as decode_error:
        raise _invalid(
            FILE,
            decode_error.start,
            "must be UTF-8 text",
            "save perf/budgets.yml as UTF-8",
        ) from decode_error
    document = parse_yaml(FILE, text)
    if error := best_match(schema_errors(document, "budgets")):
        field, separator, sentence = describe(error).partition(": ")
        if not separator:
            field, sentence = FILE, field
        rule, _, suggestion = sentence.partition("; ")
        value = error.instance
        if error.validator == "additionalProperties":
            key = next(
                key for key in value if key not in error.schema.get("properties", {})
            )
            value = value[key]
        elif error.validator == "required":
            key = next(key for key in error.validator_value if key not in value)
            field = f"{field}.{key}" if field != FILE else key
            value = None
        elif error.validator == "not":
            key = error.schema["not"]["required"][0]
            field, value = f"{field}.{key}", value[key]
        elif error.validator in {"minItems", "maxItems", "minLength", "maxLength"}:
            value = len(value)
        raise _invalid(field or FILE, value, rule or field, suggestion)
    entries = document["budgets"]
    suggestion = "give each budget a different snake_case name"
    try:
        check_names_once(
            FILE,
            [entry["name"] for entry in entries],
            prefix="budgets",
            suggestion=suggestion,
        )
    except ProjectError as names_error:
        field, _, sentence = str(names_error).removeprefix(f"{FILE}: ").partition(": ")
        index = int(field.removeprefix("budgets[").split("]", 1)[0])
        raise _invalid(
            field,
            entries[index]["name"],
            sentence.removesuffix(f"; {suggestion}"),
            suggestion,
        ) from names_error
    return Budgets(
        tuple(
            Budget(
                name=entry["name"],
                measure=entry["measure"],
                maximum=entry["maximum"],
                selector=entry.get("selector"),
                template=entry.get("template"),
            )
            for entry in entries
        )
    )


def _invalid(field: str, value: object, rule: str, suggestion: str) -> BudgetError:
    measured: str | float | None
    if isinstance(value, float) and not math.isfinite(value):
        measured = str(value)
    elif value is None or isinstance(value, (str, int, float)):
        measured = value
    else:
        measured = json.dumps(value)
    return BudgetError(
        f"{FILE + ': ' if field != FILE else ''}{field}: {rule}; {suggestion}",
        Refusal(codes.PERF_RULES_INVALID, field, measured, rule, suggestion),
    )
