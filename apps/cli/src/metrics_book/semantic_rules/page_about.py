"""The `about:` rows of each page against the page documentation template."""

from collections.abc import Sequence
from dataclasses import replace
from difflib import get_close_matches
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.page_about import (
    MAX_QUESTIONS,
    answered,
    answers_for_itself,
    applying,
    page_tags,
    question_rows,
    rows_of,
)
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.quality.templates import Documentation
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import Document, read_document


def check_page_about(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """A report that leaves a section unanswered is a warning, and a refusal when
    the template says `required: true`. A key no section has is refused: it would
    be shown and scored nowhere."""
    home = root.parent
    loaded = load_conventions(home)
    template = (loaded.documentation if loaded else Documentation()).template("page")
    found: list[Problem] = []
    try:
        pages = load_pages(home)
    except ProjectError:
        # A page that breaks its schema is check_pages' finding, on its line.
        return found
    for page in pages:
        rows, tags = rows_of(page), page_tags(page)
        sections = applying(template, tags)
        known = {s.id: s for s in sections}
        path = home / "pages" / f"{page.path}.yml"
        document = read_document(path, path.read_text())

        def problem(
            where: tuple[str | int, ...],
            code: str,
            value: object,
            rule: str,
            suggestion: str,
            *,
            document: Document = document,
            severity: str = "error",
        ) -> None:
            found.append(
                replace(
                    document.problem(where, rule),
                    code=code,
                    value=value,
                    rule=rule,
                    suggestion=suggestion,
                    severity=severity,
                )
            )

        first: dict[str, int] = {}
        for index, row in enumerate(rows):
            for key in row:
                if key not in known:
                    nearest = get_close_matches(key, known, n=1, cutoff=0)
                    problem(
                        ("about", index, key),
                        codes.PAGES_ABOUT_UNKNOWN_SECTION,
                        key,
                        "about: takes the sections of the page template that apply "
                        "to this page",
                        f"Use {nearest[0]}, or add the section under "
                        "documentation.page.sections in conventions.yml"
                        if nearest
                        else "Remove this key: the page template has no section",
                    )
                elif known[key].origin == "project":
                    if key in first:
                        problem(
                            ("about", index, key),
                            codes.PAGES_ABOUT_REPEATED,
                            key,
                            "A project's own section is answered once per report",
                            f"Keep {key}: in row {first[key] + 1} of about: only",
                        )
                    first.setdefault(key, index)
        asked = question_rows(template, tags, rows)
        if len(asked) > MAX_QUESTIONS:
            problem(
                ("about", asked[MAX_QUESTIONS]),
                codes.PAGES_ABOUT_TOO_MANY,
                len(asked),
                f"A report answers at most {MAX_QUESTIONS} questions",
                f"Keep {MAX_QUESTIONS} rows, or split the report",
            )
        if not answers_for_itself(page):
            continue
        # One problem per page and severity, naming every section it lacks.
        for required in (True, False):
            missing = [
                s.id
                for s in sections
                if s.required is required and not answered(s, template, tags, rows)[0]
            ]
            if missing:
                problem(
                    ("about",),
                    codes.PAGES_ABOUT_MISSING,
                    missing,
                    "A report says " + ", ".join(s.name.lower() for s in sections),
                    "Write "
                    + ", ".join(f"{name}:" for name in missing)
                    + f" under about: in pages/{page.path}.yml",
                    severity="error" if required else "warning",
                )
    return found
