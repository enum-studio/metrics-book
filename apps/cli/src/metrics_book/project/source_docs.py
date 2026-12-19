"""A pipeline package's `catalog.json`: the words the catalog shows for a source.

`mb check` and the runner read the file by this one rule. The check refuses
what is wrong with it. A run does not: these are words, so it publishes, leaves
out what it cannot use and reports it
(docs/standards/pipelines.md, What the catalog says of a source).
"""

import json
import re
from dataclasses import dataclass, replace
from pathlib import Path

from metrics_book.project import ProjectError
from metrics_book.project.labels import NAME
from metrics_book.project.syncs import safe_input

FILE = "catalog.json"
KEYS = ("owner", "description", "grains", "labels")
OWNER_MAX = 128
DESCRIPTION_MAX = 512
GRAIN_MAX = 512
LABELS_MAX = 20
# A key or a label comes from the file, so a message shows only this much of it.
SHOWN = 64
# What Postgres refuses in text and in JSON.
UNSTORABLE = re.compile("[\x00\ud800-\udfff]")


@dataclass(frozen=True)
class SourceDocProblem:
    """One thing wrong with the file: where, what was measured, and the fix."""

    field: str
    value: str | int
    rule: str
    suggestion: str
    # The top-level key a run leaves out for this, none for the whole file.
    key: str | None = None


class SourceDocsError(ProjectError):
    """A file that cannot be read, naming the source's file, field and measure."""

    def __init__(self, package: str, problem: SourceDocProblem) -> None:
        field_name = f"{relative(package)}:{problem.field}"
        super().__init__(
            describe(package, problem),
            field=field_name,
            value=problem.value,
            suggestion=problem.suggestion,
        )


def relative(package: str) -> str:
    return f"pipelines/{package}/{FILE}"


def describe(package: str, problem: SourceDocProblem) -> str:
    return (
        f"{relative(package)}: {problem.field}: {problem.rule}; it is {problem.value}"
    )


def left_out(package: str, problem: SourceDocProblem) -> str:
    """What a run reports. A key with anything wrong in it goes whole: one long
    grain drops every grain."""
    if problem.key is None:
        what = "the file"
    else:
        what = f"all of `{problem.key if problem.key in KEYS else problem.field}`"
    return f"{describe(package, problem)}; the run leaves out {what}"


def usable(doc: object, problems: list[SourceDocProblem]) -> dict[str, object]:
    """The keys of the file that nothing is wrong with."""
    if not isinstance(doc, dict):
        return {}
    refused = {problem.key for problem in problems}
    return {key: doc[key] for key in KEYS if key in doc and key not in refused}


def read_source_doc(project_root: Path, package: str) -> object:
    """The package's file, parsed, or None where it has none."""
    path = safe_input(project_root, relative(package), optional=True)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, RecursionError) as error:
        raise SourceDocsError(
            package,
            SourceDocProblem(
                "file",
                type(error).__name__,
                "is UTF-8 JSON",
                f"Correct {relative(package)} so that it parses as JSON.",
            ),
        ) from None


def source_doc_problems(doc: object) -> list[SourceDocProblem]:
    """Everything that cannot be used of one parsed file."""
    if not isinstance(doc, dict):
        return [
            SourceDocProblem(
                "file",
                type(doc).__name__,
                "is a JSON object",
                f"Write an object with any of {', '.join(KEYS)}.",
            )
        ]
    found = [
        SourceDocProblem(
            _shown(key),
            _shown(key),
            f"is not a key of this file, which holds {', '.join(KEYS)}",
            f"Remove `{_shown(key)}`.",
            key,
        )
        for key in doc
        if key not in KEYS
    ]
    for key, limit in (("owner", OWNER_MAX), ("description", DESCRIPTION_MAX)):
        if doc.get(key) is not None:
            found.extend(replace(it, key=key) for it in _text(key, doc[key], limit))
    grains = doc.get("grains", {})
    if not isinstance(grains, dict):
        found.append(
            SourceDocProblem(
                "grains",
                type(grains).__name__,
                "maps a resource or table name to the words for one row",
                'Write `"grains": {"orders": "One row per order."}`, or remove it.',
                "grains",
            )
        )
    else:
        for name, grain in grains.items():
            found.extend(
                replace(it, key="grains")
                for it in _text(f"grains.{_shown(name)}", grain, GRAIN_MAX)
            )
    found.extend(replace(it, key="labels") for it in _labels(doc.get("labels", [])))
    return found


def _shown(text: str) -> str:
    """A name from the file as a message, a terminal and the database take it."""
    return UNSTORABLE.sub("\ufffd", text)[:SHOWN]


def _text(field: str, value: object, limit: int) -> list[SourceDocProblem]:
    if not isinstance(value, str):
        return [
            SourceDocProblem(
                field,
                type(value).__name__,
                f"is text of at most {limit} characters",
                f"Write `{field}` as text.",
            )
        ]
    if UNSTORABLE.search(value):
        return [
            SourceDocProblem(
                field,
                "a character the database cannot store",
                "holds no NUL or unpaired surrogate",
                f"Retype `{field}`.",
            )
        ]
    if len(value) <= limit:
        return []
    return [
        SourceDocProblem(
            field,
            len(value),
            f"is at most {limit} characters",
            f"Shorten `{field}` by {len(value) - limit} characters.",
        )
    ]


def _labels(labels: object) -> list[SourceDocProblem]:
    if not isinstance(labels, list):
        return [
            SourceDocProblem(
                "labels",
                type(labels).__name__,
                "is a list of label names",
                'Write `"labels": ["shopify"]`, or remove it.',
            )
        ]
    found = []
    if len(labels) > LABELS_MAX:
        found.append(
            SourceDocProblem(
                "labels",
                len(labels),
                f"holds at most {LABELS_MAX} labels",
                f"Remove {len(labels) - LABELS_MAX} of them.",
            )
        )
    seen: set[str] = set()
    for index, label in enumerate(labels):
        field = f"labels[{index}]"
        if not isinstance(label, str) or not NAME.fullmatch(label):
            shown = _shown(label) if isinstance(label, str) else type(label).__name__
            found.append(
                SourceDocProblem(
                    field,
                    shown,
                    "is a label name: a lowercase letter, then lowercase letters, "
                    "digits and _, at most 63 characters",
                    "Use a name declared in labels.yml.",
                )
            )
        elif label in seen:
            found.append(
                SourceDocProblem(
                    field,
                    label,
                    "names each label once",
                    f"Remove the second `{label}`.",
                )
            )
        else:
            seen.add(label)
    return found
