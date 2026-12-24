"""The `title` and `about:` of each page's data blocks against the block
documentation template (metrics_book.block_about). A missing answer or a repeated
name is a warning, so a project that writes neither still passes. A refusal is a
section the project requires, or a key no section has."""

import unicodedata
from collections.abc import Sequence
from dataclasses import replace
from difflib import get_close_matches
from pathlib import Path

from metrics_book.block_about import (
    OPENS,
    Block,
    allowed,
    blocks_of,
    gaps,
    tags_of,
)
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.pages import Page, load_pages
from metrics_book.project.table_splits import table_splits
from metrics_book.quality.templates import Documentation, Template
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import Document, read_document

TITLE_RULE = "pages.block_title_missing"


def check_block_about(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """A guide is asked nothing: only a key no section has, or a project's section
    written twice, is refused on one."""
    home = root.parent
    loaded = load_conventions(home)
    template = (loaded.documentation if loaded else Documentation()).template("block")
    try:
        pages = load_pages(home)
    except ProjectError:
        # A page that breaks its schema is check_pages' finding, on its line.
        return []
    found: list[Problem] = []
    # The first block that asks each question, across the project.
    asked: dict[str, tuple[str, Block]] = {}
    for page in pages:
        path = home / "pages" / f"{page.path}.yml"
        document = read_document(path, path.read_text())
        found += _keys(page, document, template)
        found += _opens(page, document)
        if page.kind == "guide":
            continue
        found += _missing(page, document, template)
        # A title is the author's choice; a project may stop being told of one.
        file = f"pages/{page.path}.yml"
        ask = TITLE_RULE not in conventions.off and not (
            exceptions is not None and exceptions.waives(TITLE_RULE, file, path=True)
        )
        found += _titles(page, document, ask=ask)
        for block in blocks_of(page):
            for index, row in enumerate(block.rows):
                if "question" not in row:
                    continue
                first = asked.setdefault(
                    same_question(row["question"]), (page.path, block)
                )
                if first != (page.path, block):
                    found.append(
                        _problem(
                            document,
                            (*block.where, "about", index, "question"),
                            codes.PAGES_BLOCK_QUESTION_REPEATED,
                            row["question"],
                            f"Two blocks hold one question: {block.name} and "
                            f"{first[1].name} in pages/{first[0]}.yml",
                            "Say what each block answers in its own words, or "
                            "remove the block that shows the same thing",
                            severity="warning",
                        )
                    )
    return found


def _problem(
    document: Document,
    where: tuple[str | int, ...],
    code: str,
    value: object,
    rule: str,
    suggestion: str,
    *,
    severity: str = "error",
) -> Problem:
    return replace(
        document.problem(where, rule),
        code=code,
        value=value,
        rule=rule,
        suggestion=suggestion,
        severity=severity,
    )


def _keys(page: Page, document: Document, template: Template) -> list[Problem]:
    found = []
    for block in blocks_of(page):
        known = {s.id: s for s in allowed(template, tags_of(page, block.kind))}
        first: dict[str, int] = {}
        for index, row in enumerate(block.rows):
            for key in row:
                if key == OPENS:
                    continue
                where = (*block.where, "about", index, key)
                if key not in known:
                    nearest = get_close_matches(key, known, n=1, cutoff=0)[0]
                    found.append(
                        _problem(
                            document,
                            where,
                            codes.PAGES_ABOUT_UNKNOWN_SECTION,
                            key,
                            "A block's about: takes the block documentation "
                            f"sections that apply to it, and {block.name} has no "
                            f"section {key}",
                            f"Use {nearest}, or add the section under "
                            "documentation.block.sections in conventions.yml",
                        )
                    )
                elif known[key].origin == "project":
                    if key in first:
                        found.append(
                            _problem(
                                document,
                                where,
                                codes.PAGES_ABOUT_REPEATED,
                                key,
                                "A project's own section is answered once per block",
                                f"Keep {key}: in row {first[key] + 1} of about: only",
                            )
                        )
                    first.setdefault(key, index)
    return found


def _opens(page: Page, document: Document) -> list[Problem]:
    """`opens` names a split the block's table offers, as a reader's press does."""
    found = []
    for block in blocks_of(page):
        offered = (
            [split["rows"] for split in table_splits(block.inputs)]
            if block.kind == "table"
            else []
        )
        for index, row in enumerate(block.rows):
            split = row.get(OPENS, {}).get("split")
            if split is None or split in offered:
                continue
            found.append(
                _problem(
                    document,
                    (*block.where, "about", index, OPENS, "split"),
                    codes.PAGES_ABOUT_OPENS_NOT_OFFERED,
                    split,
                    "opens: names one of the splits a table's rows list offers, "
                    f"and {block.name} has no split {split}",
                    f"Use one of {', '.join(offered)}, or remove opens:"
                    if offered
                    else "Remove opens:, or write the table's rows as a list of "
                    "the dimensions its reader picks from",
                )
            )
    return found


def _missing(page: Page, document: Document, template: Template) -> list[Problem]:
    """One problem per page and severity, naming every block and what it lacks."""
    found = []
    lacking = gaps(page, template)
    for required in (True, False):
        named = [
            (block, [s.id for s in missing if s.required is required])
            for block, missing in lacking
        ]
        named = [(block, ids) for block, ids in named if ids]
        if not named:
            continue
        said = [f"{block.name}: {', '.join(ids)}" for block, ids in named]
        keys = dict.fromkeys(key for _, ids in named for key in ids)
        found.append(
            _problem(
                document,
                named[0][0].where,
                codes.PAGES_BLOCK_ABOUT_MISSING,
                said,
                ("Required of a block and missing: " if required else "Missing: ")
                + "; ".join(said),
                "Write "
                + ", ".join(f"{key}:" for key in keys)
                + " under about: on each block named, in "
                f"pages/{page.path}.yml",
                severity="error" if required else "warning",
            )
        )
    return found


def _sharing_a_row(page: Page) -> set[tuple[int, int]]:
    """The tile blocks a dashboard draws in one row with a neighbour, as
    `sectionRows` of the web app's content.tsx lays them out: the section's
    title names that row, and a title on one of them would start a row of its
    own."""
    shared: set[tuple[int, int]] = set()
    if page.kind != "dashboard":
        return shared
    for number, section in enumerate(page.document["sections"]):
        rows: list[list[int]] = []
        tiles = False
        for index, block in enumerate(section["blocks"]):
            for kind, inputs in block.items():
                fits = (
                    kind == "kpi_tiles"
                    and inputs.get("width", "full") == "full"
                    and "draw" not in inputs
                )
                if fits and tiles and not inputs.keys() & {"title", "hint"}:
                    rows[-1].append(index)
                else:
                    rows.append([index])
                tiles = fits
        shared.update((number, at) for row in rows if len(row) > 1 for at in row)
    return shared


def _titles(page: Page, document: Document, *, ask: bool) -> list[Problem]:
    found = []
    held = blocks_of(page)
    first: dict[str, Block] = {}
    for block in held:
        title = block.inputs.get("title")
        if title is None:
            continue
        if title in first:
            found.append(
                _problem(
                    document,
                    (*block.where, "title"),
                    codes.PAGES_BLOCK_TITLE_REPEATED,
                    title,
                    f"Two blocks of a page share a title: {first[title].name} and "
                    f"{block.name}",
                    "Give each block a title that says which one it is",
                    severity="warning",
                )
            )
        first.setdefault(title, block)
    shared = _sharing_a_row(page)
    for number in dict.fromkeys(block.section for block in held):
        section = [block for block in held if block.section == number]
        untitled = [
            block
            for block in section
            if "title" not in block.inputs and (number, block.index) not in shared
        ]
        if ask and len(section) > 1 and untitled:
            said = [block.name for block in untitled]
            found.append(
                _problem(
                    document,
                    untitled[0].where,
                    codes.PAGES_BLOCK_TITLE_MISSING,
                    said,
                    "A section with several data blocks names each: " + "; ".join(said),
                    "Write title: on each block named, at most 32 characters. A "
                    f"project that wants none lists {TITLE_RULE} under off: in "
                    "conventions.yml",
                    severity="warning",
                )
            )
    return found


def same_question(question: str) -> str:
    """A question as it is compared: case and punctuation make no difference."""
    words = "".join(
        " " if unicodedata.category(each).startswith("P") else each
        for each in question.casefold().replace("'", "").replace("\u2019", "")
    )
    return " ".join(words.split())
