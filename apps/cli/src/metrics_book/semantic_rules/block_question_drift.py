"""Warns where what a block shows changed and its questions did not
(docs/specs/2026-12-23-questions-on-blocks.md, T6): a metric is swapped, the
question stays, and search sends people to a wrong answer. The working tree is
compared with the change base, as `mb check` takes it.

A block has no name of its own, so its questions are what finds it again, also
after it moved. What it shows is what a saved block's key is made of
(apps/api/src/services/space-blocks.ts), with a table's rows and a map's points,
which that key leaves out.
"""

import json
from collections.abc import Mapping, Sequence
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

from metrics_book.block_about import Block, blocks_of
from metrics_book.checks.changes import ChangesError, changed_since_base
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.pages import Page, load_pages
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.block_about import same_question
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import read_document

# What a saved block's key leaves out, as space-blocks.ts lists it.
_COSMETIC = frozenset(
    {
        "title",
        "about",
        "template",
        "settings",
        "width",
        "draw",
        "exports",
        "subtitle",
        "hint",
        "hint_metrics",
    }
)


def _canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, default=str)


def _ref(entry: object) -> str | None:
    """A metric, column or record a block reads, as its key names it."""
    if isinstance(entry, str):
        return entry
    if not isinstance(entry, Mapping):
        return None
    if isinstance(metric := entry.get("metric"), str):
        name = f"{entry.get('dataset', '')}.{metric}"
        where = entry.get("where")
        return name if where is None else f"{name}:{_canonical(where)}"
    for kind in ("dimension", "record"):
        if isinstance(entry.get(kind), str):
            return f"{kind}:{entry[kind]}"
    return None


def _listed(value: object) -> list[Any]:
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def shown(kind: str, inputs: Mapping[str, Any]) -> str:
    """What the block shows: the same text while a saved block stays the same
    and its rows do."""
    custom = kind == "custom"
    # A custom block's `metrics` only say what its script is told of.
    entries = [
        inputs.get("metric"),
        *([] if custom else _listed(inputs.get("metrics"))),
        *_listed(inputs.get("columns")),
    ]
    refs = [f"dataset:{name}" for name in _listed(inputs.get("datasets"))]
    refs += [ref for entry in entries if (ref := _ref(entry)) is not None]
    settings = inputs.get("settings") if custom else None
    if settings is not None:
        refs.append(f"script:{_canonical(inputs.get('script'))}")
        refs.append(f"settings:{_canonical(settings)}")
    what: object = sorted(set(refs)) or {
        key: value for key, value in inputs.items() if key not in _COSMETIC
    }
    # A row entry's button, label or link is not what a row is.
    rows = [
        row.get("dimension") if isinstance(row, Mapping) else row
        for row in _listed(inputs.get("rows"))
    ]
    return _canonical([kind, what, rows, inputs.get("points")])


def _questions(rows: object) -> frozenset[str]:
    return frozenset(
        same_question(row["question"])
        for row in _listed(rows)
        if isinstance(row, Mapping) and isinstance(row.get("question"), str)
    )


def _before(files: Mapping[str, str | None]) -> dict[frozenset[str], set[str]]:
    """What each set of questions stood on in the changed files at the base. A
    file the base could not read as a page holds nothing to compare."""
    found: dict[frozenset[str], set[str]] = {}
    for path, text in files.items():
        if text is None or not path.endswith(".yml"):
            continue
        try:
            document = parse_yaml(path, text)
        except ProjectError:
            continue
        if not isinstance(document, Mapping):
            continue
        for section in _listed(document.get("sections")):
            if not isinstance(section, Mapping):
                continue
            for block in _listed(section.get("blocks")):
                if not isinstance(block, Mapping):
                    continue
                for kind, inputs in block.items():
                    if isinstance(inputs, Mapping) and (
                        asked := _questions(inputs.get("about"))
                    ):
                        found.setdefault(asked, set()).add(shown(str(kind), inputs))
    return found


def check_block_question_drift(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """Nothing outside a Git repository, or where no block asks anything."""
    home = root.parent
    if not any((each / ".git").exists() for each in (home, *home.parents)):
        return []
    try:
        pages = load_pages(home)
    except ProjectError:
        # A page that breaks its schema is check_pages' finding, on its line.
        return []
    asking: list[tuple[Page, Block, frozenset[str]]] = [
        (page, block, asked)
        for page in pages
        for block in blocks_of(page)
        if (asked := _questions(block.rows))
    ]
    if not asking:
        return []
    problem = partial(_warning, home)
    try:
        files = changed_since_base(home, "pages")
    except ChangesError as error:
        page, block, _ = asking[0]
        return [
            problem(
                page,
                block,
                codes.PAGES_BLOCK_QUESTIONS_NOT_COMPARED,
                str(error),
                f"Whether a block changed under its questions was not checked: {error}",
                "Fetch main with its history, then run mb check again",
            )
        ]
    before = _before(files)
    found = []
    for page, block, asked in asking:
        if (
            f"pages/{page.path}.yml" not in files
            or asked not in before
            or shown(block.kind, block.inputs) in before[asked]
        ):
            continue
        questions = [row["question"] for row in block.rows if "question" in row]
        found.append(
            problem(
                page,
                block,
                codes.PAGES_BLOCK_QUESTION_STALE,
                questions,
                f"{block.name} shows something else than before this change, and "
                "its questions are as they were: " + " ".join(questions),
                "Read each question against what the block shows now, and rewrite "
                "the ones it no longer answers",
            )
        )
    return found


def _warning(
    home: Path,
    page: Page,
    block: Block,
    code: str,
    value: object,
    rule: str,
    suggestion: str,
) -> Problem:
    path = home / "pages" / f"{page.path}.yml"
    document = read_document(path, path.read_text())
    return replace(
        document.problem((*block.where, "about"), rule),
        code=code,
        value=value,
        rule=rule,
        suggestion=suggestion,
        severity="warning",
    )
