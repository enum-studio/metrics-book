"""The Guides tree a project shows: the core's app guides, then what its
shell.yml `guides` key hides, replaces and adds
(docs/specs/2026-12-02-in-app-help.md, R1 to R4).

The core's guides are listed from the wheel's assets/app_guides/, never copied
into the project. This module reads them and resolves the project's key; mb
build writes the result into the page catalog, and mb check refuses what it
cannot resolve.
"""

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from functools import cache
from typing import Any

import yaml

from metrics_book.app_guides import SECTIONS
from metrics_book.assets import ASSETS

# An app guide, the core's or a project's, takes at most this long to read (A6).
GUIDE_LIMIT_MINUTES = 3
FOLDER = ASSETS / "app_guides"


@dataclass(frozen=True)
class CoreGuide:
    slug: str
    path: str
    title: str
    screens: tuple[str, ...]
    feature: str | None
    order: int
    section: str
    digest: str
    document: Mapping[str, Any]
    # The jobs it covers, each {title, line, anchor}, for the Guides overview.
    jobs: tuple[Mapping[str, str], ...] = ()


@dataclass(frozen=True)
class GuideEntry:
    """One entry of guides.pages, as written."""

    page: str
    replaces: str | None
    reviewed: str | None
    section: str | None
    index: int


@dataclass(frozen=True)
class TreePage:
    """A page of the Guides tree: the project's page, or a core guide."""

    path: str
    section: str
    core: bool
    feature: str | None
    screens: tuple[str, ...]
    core_guide: CoreGuide | None = None


@cache
def core_guides() -> tuple[CoreGuide, ...]:
    """The core's app guides in `order:`, as the wheel ships them."""
    index = json.loads((FOLDER / "index.json").read_text(encoding="utf-8"))
    return tuple(
        CoreGuide(
            slug=entry["slug"],
            path=entry["path"],
            title=entry["title"],
            screens=tuple(entry["screens"]),
            feature=entry["feature"],
            order=entry["order"],
            section=entry["section"],
            digest=entry["digest"],
            jobs=tuple(entry.get("jobs", [])),
            document=yaml.safe_load(
                (FOLDER / f"{entry['slug']}.yml").read_text(encoding="utf-8")
            ),
        )
        for entry in index
    )


def entries(guides: Mapping[str, Any] | None) -> list[GuideEntry]:
    """guides.pages in the order written."""
    found = []
    for index, entry in enumerate((guides or {}).get("pages", [])):
        if isinstance(entry, str):
            found.append(GuideEntry(entry, None, None, None, index))
        else:
            found.append(
                GuideEntry(
                    entry["page"],
                    entry.get("replaces"),
                    entry.get("reviewed"),
                    entry.get("section"),
                    index,
                )
            )
    return found


def resolve(guides: Mapping[str, Any] | None) -> list[TreePage]:
    """The tree's pages in the app's order: sections in R1's order; in each,
    the project's own guides first as written, then the core's in `order:`.
    A replacement takes the replaced guide's place and its screens, even when
    the slug is also hidden. A hidden or replaced core guide is gone. An entry
    naming a slug the core does not ship is skipped here; mb check refuses it."""
    hidden = set((guides or {}).get("hide", []))
    own = entries(guides)
    by_slug = {guide.slug: guide for guide in core_guides()}
    replaced: dict[str, GuideEntry] = {}
    for entry in own:
        if entry.replaces in by_slug:
            replaced.setdefault(entry.replaces, entry)
    sections: dict[str, list[TreePage]] = {key: [] for key in SECTIONS}
    for entry in own:
        if entry.replaces is not None:
            continue
        section = entry.section or "start"
        feature = "book" if section == "book" else None
        sections[section].append(TreePage(entry.page, section, False, feature, ()))
    for guide in core_guides():
        if (swap := replaced.get(guide.slug)) is not None:
            section = swap.section or guide.section
            feature = "book" if section == "book" else guide.feature
            sections[section].append(
                TreePage(swap.page, section, False, feature, guide.screens)
            )
        elif guide.slug not in hidden:
            sections[guide.section].append(
                TreePage(
                    guide.path,
                    guide.section,
                    True,
                    guide.feature,
                    guide.screens,
                    guide,
                )
            )
    return [page for key in SECTIONS for page in sections[key]]


def tree(pages: Sequence[TreePage]) -> list[dict[str, Any]]:
    """What the catalog's shell carries: the sections with their pages, none
    empty, and a core guide's jobs. A hidden or replaced core guide is not in
    the tree, so its jobs are gone with it. The api adds titles, the feature
    rule and the reader's decisions."""
    return [
        {
            "key": key,
            "title": title,
            "pages": [
                {
                    "path": page.path,
                    "core": page.core,
                    "feature": page.feature,
                    **(
                        {"jobs": [dict(job) for job in page.core_guide.jobs]}
                        if page.core_guide is not None and page.core_guide.jobs
                        else {}
                    ),
                }
                for page in pages
                if page.section == key
            ],
        }
        for key, title in SECTIONS.items()
        if any(page.section == key for page in pages)
    ]
