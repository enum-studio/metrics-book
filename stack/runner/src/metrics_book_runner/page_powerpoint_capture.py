"""Read authorized page blocks inside the existing confined browser renderer."""

from dataclasses import dataclass
from typing import Any

from playwright.sync_api import Locator, Page

MAX_POWERPOINT_BYTES = 50 * 1024 * 1024
# The page is built in a way this file does not know; trying again cannot help.
PAGE_NOT_READ = "preview_page_not_read"
# How a drawn page is built (apps/web/src/pages/content.tsx); a web test holds it
# to these four.
TITLE_SELECTOR = "main header h1"
SECTION_SELECTOR = "main .block-stack > section"
BLOCK_SELECTOR = ":scope > div > [data-block]"
ANY_BLOCK_SELECTOR = "main [data-block]"

# Only read the existing DOM. In particular, never follow a CSV link or issue
# another query: all data belongs to the renderer's already authorized reads.
CAPTURE_PAGE = """([titleAt, sectionsAt, blocksAt, anyBlock]) => {
  const root = getComputedStyle(document.documentElement);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d');
  const color = (role) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = root.getPropertyValue('--mb-' + role).trim();
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3)
      .map(value => value.toString(16).padStart(2, '0')).join('');
  };
  const family = (role) => root.getPropertyValue('--font-' + role).trim()
    .split(',')[0].trim().replace(/^["']|["']$/g, '');
  const visible = element => element.checkVisibility({
    opacityProperty: true, visibilityProperty: true,
  });
  const text = element => element?.textContent?.trim() ?? '';
  // Which figures the page's filters miss, a line each (pages/reach.tsx).
  const note = lines => Array.from(lines).map(text).join('\\n');
  const box = element => {
    const rect = element.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height];
  };
  const cells = block => {
    // A table's drawing is a picture, its Total with it: that alone is no table.
    if (block.querySelector('iframe[data-custom-settled]')) return [];
    const action = block.querySelector('table tbody .data-actions')?.cellIndex;
    return Array.from(block.querySelectorAll('table tr'))
      .map(row => Array.from(row.querySelectorAll(':scope > th, :scope > td'))
        .filter((cell, index) => index !== action).map((cell, index) =>
          // A part stands under its row, set in as the page sets it in.
          (index === 0 && row.classList.contains('data-part') ? '    ' : '')
            // A table with cards for a narrow place holds its headings twice.
            + text(cell.querySelector(':scope > .data-heading') ?? cell)));
  };
  // The Total and the line on parts left out stand last, whatever is cut above.
  const closing = block => {
    const rows = Array.from(block.querySelectorAll('table tr')).reverse();
    const other = rows.findIndex(row => !row.matches(
      '[data-table-total], .table-total, :has([data-parts-left])'));
    return other < 0 ? rows.length : other;
  };
  const tiles = block => {
    const found = Array.from(block.querySelectorAll('[data-kpi-tile]'));
    if (found.some(tile => !tile.querySelector('[data-kpi-value]'))) return [];
    return found.map(tile => ({
      label: text(tile.querySelector('p:first-child')),
      value: text(tile.querySelector('[data-kpi-value]')),
      change: text(tile.querySelector('[data-kpi-change]')),
    }));
  };
  return {
    title: text(document.querySelector(titleAt)),
    // An entity page is titled with the entity; this says which page it is, and
    // what its header says of the entity.
    parameter: [
      text(document.querySelector('main header .page-crumb')),
      [
        text(document.querySelector('[data-page-status]')),
        ...Array.from(document.querySelectorAll('[data-page-facts] > div'))
          .map(fact => Array.from(fact.children).map(text).join(': ')),
      ].filter(Boolean).join('; '),
      // The header's own, which stands beside no block.
      note(Array.from(document.querySelectorAll('main [data-reach-note] > p'))
        .filter(line => !line.closest('[data-block]'))),
    ].filter(Boolean).join('\\n'),
    filter_summary: text(document.querySelector('[data-export-filters]')),
    scale: window.devicePixelRatio,
    draws: Array.from(document.querySelectorAll(anyBlock)).some(visible),
    text_font: family('text'), display_font: family('display'),
    ink: color('ink'), surface: color('surface'), accent: color('accent'),
    sections: Array.from(document.querySelectorAll(sectionsAt))
      .map((section, index) => ({
        index, visible: visible(section),
        title: text(section.querySelector(':scope > h2')),
        blocks: Array.from(section.querySelectorAll(blocksAt))
          .map((block, index) => ({
            index, visible: visible(block),
            kind: block.getAttribute('data-block'), box: box(block),
            cells: cells(block), tiles: tiles(block),
            opened: block.querySelector(
              'tr.data-part, tr.data-note:not(:has([data-parts-left]))') !== null,
            closing: closing(block),
            parts: Array.from(block.querySelectorAll('[data-column-part]'))
              .map(part => part.getAttribute('data-column-part')),
            title: Array.from(block.querySelectorAll(
              '[data-block-title], [data-table-dates]')).map(text).join(' · '),
            note: note(block.querySelectorAll(
              '[data-tiles-left-out], [data-reach-note] > p, [data-live-note]')),
            more_rows: Array.from(block.querySelectorAll('button'))
              .some(button => text(button) === 'Next' && !button.disabled),
            csv: block.querySelector('a[download]')?.getAttribute('href') ?? '',
          })).filter(block => block.visible),
      })).filter(section => section.visible),
  };
}"""


# A table too wide for its place is drawn as parts, each with some of its columns
# (apps/web/src/pages/blocks/column-parts.tsx). This shows one of them alone, with
# its name left to the slide's title, and -1 shows them all again.
SHOW_PART = """(block, shown) => {
  block.querySelectorAll('[data-column-part]').forEach((part, index) => {
    part.style.display = shown === -1 || index === shown ? '' : 'none';
    part.querySelector('[data-column-part-name]').style.display =
      shown === -1 ? '' : 'none';
  });
  const rect = block.getBoundingClientRect();
  return [rect.x, rect.y, rect.width, rect.height];
}"""


@dataclass(frozen=True)
class Look:
    text_font: str
    display_font: str
    ink: str
    surface: str
    accent: str


@dataclass(frozen=True)
class Tile:
    label: str
    value: str
    change: str


@dataclass(frozen=True)
class Block:
    kind: str
    box: tuple[float, float, float, float]
    cells: tuple[tuple[str, ...], ...] = ()
    tiles: tuple[Tile, ...] = ()
    title: str = ""
    # What stands under the block: the figures the page's filters do not reach.
    note: str = ""
    png: bytes = b""
    more_rows: bool = False
    csv: str = ""
    # Rows of the table stand open, so their parts come on top of its rows.
    opened: bool = False
    # How many lines at the end are no row of the table: its Total, and the line
    # on which parts the file leaves out.
    closing: int = 0


@dataclass(frozen=True)
class Section:
    title: str
    blocks: tuple[Block, ...]


@dataclass(frozen=True)
class RenderedPage:
    title: str
    look: Look
    sections: tuple[Section, ...]
    parameter: str = ""
    filter_summary: str = ""


def capture_page(page: Page) -> RenderedPage:
    """Read only visible settled blocks, taking PNGs at device scale 2."""
    page.evaluate("document.fonts.ready")
    document: dict[str, Any] = page.evaluate(
        CAPTURE_PAGE,
        [TITLE_SELECTOR, SECTION_SELECTOR, BLOCK_SELECTOR, ANY_BLOCK_SELECTOR],
    )
    if document["scale"] != 2:
        raise ValueError("powerpoint_requires_2x")
    # Every page has a title, and a block on the page is in one of its sections:
    # without them the page was not read, and an empty deck must fail instead of
    # reaching the reader. A page that shows no block is empty by itself.
    read = any(section["blocks"] for section in document["sections"])
    if not document["title"] or (document["draws"] and not read):
        raise ValueError(PAGE_NOT_READ)
    sections: list[Section] = []
    image_bytes = 0

    def picture(element: Locator) -> bytes:
        nonlocal image_bytes
        png = element.screenshot(type="png", animations="disabled", scale="device")
        image_bytes += len(png)
        if image_bytes > MAX_POWERPOINT_BYTES:
            raise ValueError("too_large")
        return png

    for section in document["sections"]:
        title: str = section["title"]
        blocks: list[Block] = []
        elements = (
            page.locator(SECTION_SELECTOR).nth(section["index"]).locator(BLOCK_SELECTOR)
        )
        for block in section["blocks"]:
            element = elements.nth(block["index"])
            if block["parts"]:
                # Each part is a slide of its own, after what stands before it.
                if blocks:
                    sections.append(Section(title, tuple(blocks)))
                    blocks = []
                for index, name in enumerate(block["parts"]):
                    box = element.evaluate(SHOW_PART, index)
                    part = Block(block["kind"], tuple(box), png=picture(element))
                    named = f"{title}: {name}" if title else name
                    sections.append(Section(named, (part,)))
                element.evaluate(SHOW_PART, -1)
                continue
            native = (block["kind"] == "table" and block["cells"]) or (
                block["kind"] == "kpi_tiles" and block["tiles"]
            )
            blocks.append(
                Block(
                    kind=block["kind"],
                    box=tuple(block["box"]),
                    cells=tuple(tuple(row) for row in block["cells"]),
                    tiles=tuple(Tile(**tile) for tile in block["tiles"]),
                    title=block["title"],
                    note=block["note"],
                    png=b"" if native else picture(element),
                    more_rows=block["more_rows"],
                    csv=block["csv"],
                    opened=block["opened"],
                    closing=block["closing"],
                )
            )
        if blocks or not section["blocks"]:
            sections.append(Section(title, tuple(blocks)))
    return RenderedPage(
        document["title"],
        Look(
            *(
                document[key]
                for key in ("text_font", "display_font", "ink", "surface", "accent")
            )
        ),
        tuple(sections),
        document["parameter"],
        document["filter_summary"],
    )
