"""The shell's `guides` key: a project's own app guides, what they replace and
what it hides (docs/specs/2026-12-02-in-app-help.md, R3 and A7)."""

from collections.abc import Callable, Sequence
from dataclasses import replace
from difflib import get_close_matches
from typing import Any

from metrics_book import reading_time
from metrics_book.guide_tree import GUIDE_LIMIT_MINUTES, core_guides, entries
from metrics_book.output import codes
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import Document


def guide_problems(
    shell: Document,
    documents: Sequence[Document],
    cards_in_area: Callable[[str], int],
) -> list[Problem]:
    """What `mb check` refuses in the shell's `guides` key. A replacement that
    the core has outgrown is a note (`severity: warning`), never a failure."""
    guides = shell.value.get("guides")
    if not guides:
        return []
    found: list[Problem] = []
    home = shell.path.parent
    by_page = {
        d.path.relative_to(home / "pages").with_suffix("").as_posix(): d
        for d in documents
        if d.path != shell.path
    }
    core = {guide.slug: guide for guide in core_guides()}
    slugs = sorted(core)

    def refuse(
        where: tuple[str | int, ...],
        code: str,
        value: object,
        rule: str,
        suggestion: str,
        severity: str = "error",
    ) -> None:
        found.append(
            replace(
                shell.problem(where, rule),
                code=code,
                field=".".join(map(str, where)),
                value=value,
                rule=rule,
                suggestion=suggestion,
                severity=severity,
            )
        )

    def nearest(value: str, choices: Sequence[str]) -> str:
        close = get_close_matches(value, choices, n=1, cutoff=0)
        return close[0] if close else "none"

    for i, slug in enumerate(guides.get("hide", [])):
        if slug not in core:
            refuse(
                ("guides", "hide", i),
                codes.SHELL_GUIDE_UNKNOWN,
                slug,
                "hide names a guide the pinned core ships",
                nearest(slug, slugs),
            )
    taken: dict[str, int] = {}
    book = {
        entry if isinstance(entry, str) else entry["page"]
        for group in shell.value.get("groups", [])
        if group.get("book")
        for entry in group["pages"]
        if isinstance(entry, str) or "page" in entry
    }
    raw = guides.get("pages", [])
    for entry in entries(guides):
        i = entry.index
        at: tuple[str | int, ...] = (
            ("guides", "pages", i)
            if isinstance(raw[i], str)
            else ("guides", "pages", i, "page")
        )
        document = by_page.get(entry.page)
        if document is None:
            choices = sorted(by_page)
            refuse(
                at,
                codes.PAGES_UNKNOWN_PAGE,
                entry.page,
                "Names must exist in the project",
                nearest(entry.page, choices)
                if choices
                else "Declare a matching name in the project",
            )
        elif document.value.get("kind") != "guide":
            refuse(
                at,
                codes.SHELL_GUIDE_NOT_GUIDE,
                entry.page,
                "A guides.pages entry is a page of kind guide",
                f"Set kind: guide on {entry.page}",
            )
        else:
            _too_long(refuse, at, entry.page, document.value, cards_in_area)
        if entry.page in book:
            refuse(
                at,
                codes.SHELL_GUIDE_LISTED_TWICE,
                entry.page,
                "A page is listed in the book group or in guides.pages, not both",
                f"Keep {entry.page} in one of them",
            )
        if entry.replaces is None:
            continue
        where = ("guides", "pages", i, "replaces")
        if entry.replaces not in core:
            refuse(
                where,
                codes.SHELL_GUIDE_UNKNOWN,
                entry.replaces,
                "replaces names a guide the pinned core ships",
                nearest(entry.replaces, slugs),
            )
            continue
        if entry.replaces in taken:
            refuse(
                where,
                codes.SHELL_GUIDE_REPLACED_TWICE,
                entry.replaces,
                "One entry replaces a core guide",
                f"Keep one entry for {entry.replaces}: guides.pages "
                f"entry {taken[entry.replaces]} already replaces it",
            )
            continue
        taken[entry.replaces] = i
        digest = core[entry.replaces].digest
        if entry.reviewed != digest:
            refuse(
                ("guides", "pages", i, *(("reviewed",) if entry.reviewed else ())),
                codes.SHELL_GUIDE_REPLACED_CHANGED,
                digest,
                f"The core guide {entry.replaces} changed since "
                + (
                    f"reviewed: {entry.reviewed}"
                    if entry.reviewed
                    else "the replacement was written; no reviewed: is recorded"
                ),
                f"Read {entry.replaces} in the core's guides, then set "
                f"reviewed: {digest}",
                "warning",
            )
    return found


def _too_long(
    refuse: Callable[..., None],
    at: tuple[str | int, ...],
    page: str,
    document: dict[str, Any],
    cards_in_area: Callable[[str], int],
) -> None:
    tenths = reading_time.guide_tenths(document, cards_in_area)
    if tenths <= 600 * GUIDE_LIMIT_MINUTES:
        return
    parts = [
        (
            section.get("title") or f"section {n}",
            reading_time.tenths_to_minutes(
                reading_time.guide_tenths({"sections": [section]}, cards_in_area)
            ),
        )
        for n, section in enumerate(document.get("sections", []), 1)
    ]
    total = reading_time.tenths_to_minutes(tenths)
    refuse(
        at,
        codes.PAGES_APP_GUIDE_TOO_LONG,
        {"minutes": total, "sections": dict(parts)},
        f"An app guide takes at most {GUIDE_LIMIT_MINUTES} minutes to read",
        f"Split {page} by screen into guides of up to {GUIDE_LIMIT_MINUTES} "
        f"minutes; it takes {total:g} minutes now: "
        + ", ".join(f"{title} {minutes:g}" for title, minutes in parts),
    )
