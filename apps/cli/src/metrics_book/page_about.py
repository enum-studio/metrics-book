"""What a report says about itself: the `about:` rows of a page file.

The sections come from the page template (`metrics_book.quality.templates`),
never from fixed names. A row answers the core sections for one question, so
every row that has one of them needs all of them. A section the project added
is answered once per report, in any row.
"""

from collections.abc import Collection, Mapping, Sequence
from typing import Any

from metrics_book.project.pages import Page
from metrics_book.quality.templates import Section, Template, applies

# Rows with a core section: past this a report answers too much for one page.
MAX_QUESTIONS = 4


def rows_of(page: Page) -> list[dict[str, str]]:
    return list(page.document.get("about", []))


def page_tags(page: Page) -> list[str]:
    """What a section's `applies_to` is read against: the page's labels."""
    return [f"label:{name}" for name in page.document.get("labels", [])]


def answers_for_itself(page: Page) -> bool:
    """A guide is read, not decided on, and a sub page without its own `about:`
    takes its parent's."""
    return page.kind != "guide" and (page.parent is None or "about" in page.document)


def applying(template: Template, tags: Sequence[str]) -> list[Section]:
    return [s for s in template.sections if applies(s, tags)]


def question_rows(
    template: Template, tags: Sequence[str], rows: Sequence[Mapping[str, str]]
) -> list[int]:
    """The indexes of the rows that answer a core section."""
    core = {s.id for s in applying(template, tags) if s.origin == "core"}
    return [index for index, row in enumerate(rows) if core & row.keys()]


def answered(
    section: Section,
    template: Template,
    tags: Sequence[str],
    rows: Sequence[Mapping[str, str]],
) -> tuple[float, str]:
    """1 when the page answers the section, else 0 and what is missing."""
    if section.origin == "project":
        if any(section.id in row for row in rows):
            return 1.0, "written"
        return 0.0, f"no {section.id}: in about:"
    asked = question_rows(template, tags, rows)
    if not asked:
        return 0.0, f"no {section.id}: in about:"
    missing = [index for index in asked if section.id not in rows[index]]
    if missing:
        return 0.0, f"{len(missing)} of {len(asked)} rows have no {section.id}:"
    return 1.0, "written"


def about_of(
    page: Page, pages: Collection[Page], template: Template
) -> list[list[dict[str, Any]]]:
    """The rows as the api serves them: each answer with its section's id, name
    and origin, in template order. A sub page without its own takes its
    parent's."""
    source = page
    if "about" not in page.document and page.parent is not None:
        source = next(each for each in pages if each.path == page.parent)
    return served(rows_of(source), applying(template, page_tags(source)))


def served(
    written: Sequence[Mapping[str, str]], sections: Sequence[Section]
) -> list[list[dict[str, Any]]]:
    """Rows as the api serves them, a page's and a block's alike. A row with no
    key of these sections is left out."""
    rows = [
        [
            {
                "section": s.id,
                "name": s.name,
                "origin": s.origin,
                "text": row[s.id],
            }
            for s in sections
            if s.id in row
        ]
        for row in written
    ]
    return [row for row in rows if row]
