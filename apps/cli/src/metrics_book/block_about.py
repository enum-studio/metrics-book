"""What a data block says it answers: the `about:` rows of a block in a page file.

The sections come from the block documentation template
(`metrics_book.quality.templates`), where `applies_to` reads the page's labels and
`block:<kind>`. A kind names the block's data contract, never its drawing, so
`template:`, `draw:` and `settings:` change nothing here. A section is answered
once per block, in any of its rows. A block never takes its page's answers or a
parent page's.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from functools import cache
from typing import Any

from metrics_book import page_about
from metrics_book.project.pages import Page, block_catalog
from metrics_book.quality.templates import Section, Template, applies

# The most blocks a quality detail names.
NAMED_MOST = 5
# The key of a block's row that is no section: the press its question needs.
OPENS = "opens"


@cache
def data_blocks() -> frozenset[str]:
    """The kinds that take `about:`, as page.schema.json lists them."""
    return frozenset(
        kind
        for kind, schema in block_catalog().items()
        if "about" in schema["properties"]
    )


@dataclass(frozen=True)
class Block:
    """One data block of a page, and where it stands."""

    section: int
    index: int
    kind: str
    inputs: Mapping[str, Any]
    section_title: str | None

    @property
    def where(self) -> tuple[str | int, ...]:
        return ("sections", self.section, "blocks", self.index, self.kind)

    @property
    def place(self) -> str:
        return f"sections[{self.section}].blocks[{self.index}]"

    @property
    def name(self) -> str:
        """Its kind, what a reader calls it where that says more, and its place."""
        label = self.inputs.get("title") or self.section_title
        called = f' "{label}"' if label else ""
        return f"{self.kind}{called} at {self.place}"

    @property
    def rows(self) -> list[dict[str, Any]]:
        return list(self.inputs.get("about", []))


def blocks_of(page: Page) -> list[Block]:
    return [
        Block(number, index, kind, inputs, section.get("title"))
        for number, section in enumerate(page.document["sections"])
        for index, block in enumerate(section["blocks"])
        for kind, inputs in block.items()
        if kind in data_blocks()
    ]


def tags_of(page: Page, kind: str) -> list[str]:
    return [*page_about.page_tags(page), f"block:{kind}"]


def allowed(template: Template, tags: Sequence[str]) -> list[Section]:
    """The keys a block's rows may hold: the core ones, which are part of the page
    format, and the project's own where they apply."""
    return [s for s in template.sections if s.origin == "core" or applies(s, tags)]


def gaps(page: Page, template: Template) -> list[tuple[Block, list[Section]]]:
    """Each block something is asked of, with the asked sections it leaves out.
    `mb check` and the quality score both read this."""
    found = []
    for block in blocks_of(page):
        tags = tags_of(page, block.kind)
        asked = [s for s in template.sections if s.asked and applies(s, tags)]
        if asked:
            rows = block.rows
            found.append(
                (block, [s for s in asked if not any(s.id in row for row in rows)])
            )
    return found


def quality_answer(page: Page, template: Template) -> tuple[float, str] | None:
    """The share of the page's blocks that have every asked section, and the
    first gaps by place and kind; None where nothing is asked of its blocks.
    `mb check` names every one."""
    lacking = gaps(page, template)
    if not lacking:
        return None
    named = [
        f"{block.place} ({block.kind}): {', '.join(s.id for s in missing)}"
        for block, missing in lacking
        if missing
    ]
    if not named:
        return 1.0, "written"
    earned = (len(lacking) - len(named)) / len(lacking)
    said = f"{len(named)} of {len(lacking)} blocks lack a section: "
    shown = "; ".join(named[:NAMED_MOST])
    if len(named) > NAMED_MOST:
        shown += f"; and {len(named) - NAMED_MOST} more"
    return earned, said + shown


class Served(list[list[dict[str, Any]]]):
    """A block's rows as the catalog holds them. `mb build` resolves references in
    a block's inputs, and these are words: it leaves them as they are."""


def _served(
    written: Sequence[Mapping[str, Any]], sections: Sequence[Section]
) -> list[list[dict[str, Any]]]:
    """The rows as a page's are served, with `opens` on its row's question."""
    return [
        [
            {**entry, OPENS: row[OPENS]}
            if OPENS in row and entry["section"] == "question"
            else entry
            for entry in entries
        ]
        for row in written
        for entries in page_about.served([row], sections)
    ]


def compiled_sections(page: Page, template: Template) -> list[dict[str, Any]]:
    """The page's sections with each block's `about:` rows as the api serves them.
    A block without the key is as the file wrote it."""

    def compiled(kind: str, inputs: dict[str, Any]) -> dict[str, Any]:
        if kind not in data_blocks() or "about" not in inputs:
            return inputs
        sections = allowed(template, tags_of(page, kind))
        rows = _served(inputs["about"], sections)
        rest = {key: value for key, value in inputs.items() if key != "about"}
        return {**rest, "about": Served(rows)} if rows else rest

    return [
        {
            **section,
            "blocks": [
                {kind: compiled(kind, inputs) for kind, inputs in block.items()}
                for block in section["blocks"]
            ],
        }
        for section in page.document["sections"]
    ]
