// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

let browser: Browser | undefined;
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
const PAGES = {
  "/row-height-test": "/src/pages/row-height.fixture.ts",
  "/row-height-page": "/src/pages/row-height-page.fixture.tsx",
  "/row-height-blocks": "/src/pages/row-height-blocks.fixture.tsx",
  "/row-height-drawn": "/src/pages/blocks/drawn-table.fixture.tsx",
} as const;
beforeAll(async () => {
  vite = await startTestVite({
    name: "row-height-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
        if (path === "/report-frame") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
          return;
        }
        const script = (PAGES as Record<string, string | undefined>)[path];
        if (script === undefined) {
          next();
          return;
        }
        const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head><body><div id="root"></div><script type="module" src="${script}"></script></body></html>`;
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml(path, html)
          .then((page) => response.end(page), next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

const heights = (width: number) =>
  async function measure() {
    if (!browser || !vite) throw new Error("Browser setup incomplete");
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    try {
      await page.goto(vite.origin + "/row-height-test");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      return await page.evaluate(() => {
        const box = (selector: string) =>
          document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
        return {
          short: box('[data-block="table"] [data-card]'),
          tall: box('[data-block="waterfall"] [data-card]'),
          frame: box("iframe"),
          other: box('[data-block="pivot"] [data-card]'),
        };
      });
    } finally {
      await page.close();
    }
  };

it("draws side by side cards at one height from 64rem", async () => {
  const { short, tall, frame, other } = await heights(1920)();
  expect(tall).toBeGreaterThan(200);
  expect(Math.abs(short - tall)).toBeLessThan(1);
  // The drawing's own height is its least; it grows to the card's.
  expect(frame).toBeGreaterThan(160);
  expect(Math.abs(frame - other)).toBeLessThan(1);
});

it("leaves stacked blocks at their own heights on a phone", async () => {
  const { short, tall, frame } = await heights(375)();
  expect(short).toBeLessThan(tall - 100);
  expect(frame).toBe(160);
});

it("leaves the boxes inside a card as they are", async () => {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({
    viewport: { width: 1920, height: 850 },
  });
  try {
    await page.goto(vite.origin + "/row-height-test");
    const read = await page.evaluate(() => {
      const style = (selector: string) => {
        const element = document.querySelector(selector);
        if (element === null) throw new Error(selector);
        const { display, flexDirection, flexGrow } = getComputedStyle(element);
        return { display, flexDirection, flexGrow };
      };
      return {
        card: style("[data-nested]"),
        grid: style("[data-inner-grid]"),
        row: style("[data-inner-row]"),
        wrap: style("[data-inner-wrap]"),
        table: style("[data-inner-table]"),
      };
    });
    // The outermost card grows and keeps its own display.
    expect(read.card).toMatchObject({ display: "block", flexGrow: "1" });
    expect(read.grid).toMatchObject({ display: "grid", flexGrow: "0" });
    expect(read.row).toMatchObject({
      display: "flex",
      flexDirection: "row",
      flexGrow: "0",
    });
    expect(read.wrap).toMatchObject({ display: "block", flexGrow: "0" });
    expect(read.table).toMatchObject({ display: "block", flexGrow: "0" });
  } finally {
    await page.close();
  }
});

it("gives the room beside a taller block to a drawing, and none to its Total", async () => {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({
    viewport: { width: 1920, height: 850 },
  });
  try {
    await page.goto(vite.origin + "/row-height-drawn#listens+totals+half");
    const block = page.locator("[data-block=table]");
    await block.locator("table").waitFor({ timeout: 90_000 });
    // The frame has the height it asked for, and more from the taller block.
    const spare = () =>
      block.evaluate((cell) => {
        const box = (selector: string) => {
          const found = cell.querySelector<HTMLElement>(selector);
          if (found === null) throw new Error(selector);
          return found.getBoundingClientRect();
        };
        return {
          frame:
            box("iframe").height -
            parseFloat(cell.querySelector("iframe")?.style.height ?? ""),
          total: box(".mb-table").bottom - box("table").bottom,
        };
      });
    await expect
      .poll(async () => (await spare()).frame, { timeout: 30_000 })
      .toBeGreaterThan(100);
    expect((await spare()).total).toBeLessThan(4);
  } finally {
    await page.close();
  }
}, 120_000);

/** Every box of every block, in page order, as the browser computes it. */
const SNAPSHOT = () =>
  [...document.querySelectorAll("[data-block] *")].map((element) => {
    const { display, flexDirection, flexGrow } = getComputedStyle(element);
    return {
      name: `${element.tagName.toLowerCase()}.${(element.getAttribute("class") ?? "").slice(0, 40)}`,
      display,
      flexDirection,
      flexGrow,
      inside:
        element.parentElement?.closest(
          ".mb-card, .mb-table, .mb-kpi-row, .mb-pivot-frame, .mb-pl-frame, .mb-notice",
        ) != null,
      path: element.matches("div, section, figure, article"),
    };
  });

const READY = {
  "/row-height-page": [
    "[data-block=trend] [data-line-chart] svg",
    "[data-kpi-tile] svg",
    "[data-notice]",
  ],
  "/row-height-blocks": [
    "[data-block=waterfall] .mb-card",
    ".mb-pivot-frame",
    ".mb-pl-frame",
  ],
} as const;
for (const path of ["/row-height-page", "/row-height-blocks"] as const) {
  it(`changes no box inside a card, and no wrapper of a row or grid, on ${path}`, async () => {
    if (!browser || !vite) throw new Error("Browser setup incomplete");
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1200 },
    });
    try {
      await page.goto(vite.origin + path);
      for (const selector of READY[path])
        await page.locator(selector).first().waitFor({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.evaluate(() => {
        for (const sheet of document.querySelectorAll("style"))
          sheet.disabled = (
            sheet.getAttribute("data-vite-dev-id") ?? ""
          ).endsWith("row-height.css");
      });
      const before = await page.evaluate(SNAPSHOT);
      await page.evaluate(() => {
        for (const sheet of document.querySelectorAll("style"))
          sheet.disabled = false;
      });
      const after = await page.evaluate(SNAPSHOT);
      expect(after.length).toBe(before.length);
      expect(before.some((box) => box.flexGrow === "0")).toBe(true);
      const changed = after.flatMap((box, index) => {
        const was = before[index];
        if (was === undefined) return [];
        return was.display === box.display &&
          was.flexDirection === box.flexDirection
          ? []
          : [{ was, now: box }];
      });
      // Inside a card, nothing changes at all.
      expect(changed.filter(({ now }) => now.inside)).toEqual([]);
      // A box on the way to a card was a block: a row or a grid never turns
      // into a column.
      for (const { was } of changed)
        expect(["block", "flex-column"]).toContain(
          was.display === "flex" ? `flex-${was.flexDirection}` : was.display,
        );
      // On the page the cards sit right in their cells; in the blocks a
      // wrapper lies between, and the rule turned it into a column.
      if (path === "/row-height-blocks")
        expect(changed.length).toBeGreaterThan(0);
      else {
        // A card of tiles reaches the foot of its cell, beside a taller block.
        const gaps = await page.evaluate(() =>
          [...document.querySelectorAll("[data-block] .mb-kpi-row")].map(
            (card) =>
              (card.closest("[data-block]")?.getBoundingClientRect().bottom ??
                0) - card.getBoundingClientRect().bottom,
          ),
        );
        expect(gaps).toHaveLength(3);
        for (const gap of gaps) expect(Math.abs(gap)).toBeLessThan(1);
      }
    } finally {
      await page.close();
    }
  }, 90_000);
}

/** Opens the page of real blocks, ready, at 1920 px. */
async function openPage(width = 1920, search = "") {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({ viewport: { width, height: 1200 } });
  await page.goto(vite.origin + "/row-height-page" + search);
  // The dashboard case has tiles only, no trend.
  for (const selector of search === ""
    ? READY["/row-height-page"]
    : search.startsWith("?case=dashboard")
      ? ["[data-kpi-tile] svg"]
      : ["[data-block=trend] [data-line-chart] svg", "[data-kpi-tile] svg"])
    await page.locator(selector).first().waitFor({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}
type Opened = Awaited<ReturnType<typeof openPage>>;
const sheets = (page: Opened, off: boolean) =>
  page.evaluate((disable) => {
    for (const sheet of document.querySelectorAll("style"))
      sheet.disabled =
        disable &&
        (sheet.getAttribute("data-vite-dev-id") ?? "").endsWith(
          "row-height.css",
        );
  }, off);
/** Per tile of a section: its box and where its figures and line lie. */
const TILES = (section: number) =>
  [
    ...(document
      .querySelectorAll(".report-section-blocks")
      [section]?.querySelectorAll(".mb-kpi") ?? []),
  ].map((tile) => {
    const box = tile.getBoundingClientRect();
    const style = getComputedStyle(tile);
    const line = tile
      .querySelector("[data-line-chart]")
      ?.getBoundingClientRect();
    const label = tile
      .querySelector("[data-kpi-label]")
      ?.getBoundingClientRect();
    return {
      top: box.top,
      height: box.height,
      inner:
        box.bottom -
        parseFloat(style.paddingBottom) -
        parseFloat(style.borderBottomWidth),
      labelTop: label === undefined ? null : label.top - box.top,
      lineTop: line === undefined ? null : line.top - box.top,
      lineBottom: line?.bottom ?? null,
    };
  });

it("keeps a notice at its own height beside taller tiles", async () => {
  const page = await openPage();
  try {
    const read = await page.evaluate(() => {
      const section = document.querySelectorAll(".report-section-blocks")[1];
      const notice = section?.querySelector("[data-block] .mb-notice");
      const cell = notice?.closest("[data-block]");
      const tiles = section?.querySelector("[data-block] .mb-kpi-row");
      if (!notice || !cell || !tiles) throw new Error("No notice or tiles");
      return {
        notice: notice.getBoundingClientRect().height,
        cell: cell.getBoundingClientRect().height,
        tiles: tiles.getBoundingClientRect().height,
      };
    });
    expect(read.tiles).toBeGreaterThan(read.notice + 40);
    expect(read.cell).toBeGreaterThan(read.notice + 40);
    expect(read.notice).toBeLessThan(80);
  } finally {
    await page.close();
  }
}, 90_000);

it("anchors each sparkline to the foot of a stretched tile", async () => {
  const page = await openPage();
  try {
    const tiles = await page.evaluate(TILES, 0);
    expect(tiles.length).toBeGreaterThan(1);
    await sheets(page, true);
    const plain = await page.evaluate(TILES, 0);
    for (const [index, tile] of tiles.entries()) {
      const was = plain[index];
      // The row is stretched: the tile grew, and the line moved to its foot.
      expect(tile.height).toBeGreaterThan((was?.height ?? 0) + 40);
      expect(Math.abs((tile.lineBottom ?? 0) - tile.inner)).toBeLessThan(4);
      // The figures keep the top.
      expect(tile.labelTop).toBe(was?.labelTop);
      expect(tile.lineTop ?? 0).toBeGreaterThan((was?.lineTop ?? 0) + 40);
    }
  } finally {
    await page.close();
  }
}, 90_000);

it("leaves the tallest tile of a row as it was, and the others at the foot", async () => {
  const page = await openPage();
  try {
    const tiles = await page.evaluate(TILES, 1);
    expect(tiles.length).toBeGreaterThan(1);
    await sheets(page, true);
    const plain = await page.evaluate(TILES, 1);
    // No box and no figure moves, and the row is no taller than before.
    expect(
      tiles.map(({ top, height, labelTop }) => ({ top, height, labelTop })),
    ).toEqual(
      plain.map(({ top, height, labelTop }) => ({ top, height, labelTop })),
    );
    for (const row of new Set(tiles.map((tile) => tile.top))) {
      const moved = tiles
        .map(
          (tile, index) => (tile.lineTop ?? 0) - (plain[index]?.lineTop ?? 0),
        )
        .filter((_, index) => tiles[index]?.top === row);
      // The tallest tile of the row has no free room: its line stays. A
      // shorter one, beside it in the row, only goes down to its foot.
      expect(Math.min(...moved)).toBe(0);
      expect(Math.max(...moved)).toBeGreaterThanOrEqual(0);
    }
  } finally {
    await page.close();
  }
}, 90_000);

/** The heading of a row of tiles, its first tile and the cell round them. */
const TITLED = () => {
  const section = document.querySelectorAll(".report-section-blocks")[2];
  const frame = section?.querySelector("[data-block] > .block-titled");
  const title = frame?.querySelector("[data-block-title]");
  const tile = frame?.querySelector(".mb-kpi");
  const cell = frame?.closest("[data-block]");
  if (!frame || !title || !tile || !cell) throw new Error("No titled tiles");
  const [frameBox, titleBox, tileBox, cellBox] = [frame, title, tile, cell].map(
    (element) => element.getBoundingClientRect(),
  );
  if (!frameBox || !titleBox || !tileBox || !cellBox)
    throw new Error("No boxes");
  return {
    titleHeight: titleBox.height,
    titleTop: titleBox.top - frameBox.top,
    gap: tileBox.top - titleBox.bottom,
    tileHeight: tileBox.height,
    foot: cellBox.bottom - tileBox.bottom,
  };
};

it("keeps a heading's own height and gap, and gives the tiles the rest", async () => {
  const page = await openPage();
  try {
    const stretched = await page.evaluate(TITLED);
    await sheets(page, true);
    const plain = await page.evaluate(TITLED);
    // The heading stays where it was, as high as it was, as far from the tiles.
    expect(plain.titleHeight).toBeGreaterThan(8);
    expect(stretched.titleHeight).toBeCloseTo(plain.titleHeight, 0);
    expect(stretched.titleTop).toBeCloseTo(plain.titleTop, 0);
    expect(stretched.gap).toBeCloseTo(plain.gap, 0);
    // The tiles took the room: they grew and reach the cell's foot.
    expect(stretched.tileHeight).toBeGreaterThan(plain.tileHeight + 40);
    expect(Math.abs(stretched.foot)).toBeLessThan(1);
  } finally {
    await page.close();
  }
}, 90_000);

/** Every opened breakdown stands at its full height: none is still unfolding. */
const UNFOLDED = () => {
  const open = [
    ...document.querySelectorAll("[data-kpi-breakdown][data-open]"),
  ];
  return (
    open.length > 0 &&
    open.every(
      (each) =>
        each.getBoundingClientRect().height > 0 &&
        !each.getAnimations().some((one) => one instanceof CSSTransition),
    )
  );
};

/** Per tile: where its figures, line and breakdown lie. */
const UNFOLDED_TILES = () =>
  [...document.querySelectorAll(".mb-kpi")].map((tile) => {
    const top = tile.getBoundingClientRect().top;
    const at = (selector: string) =>
      (tile.querySelector(selector)?.getBoundingClientRect().top ?? NaN) - top;
    return {
      height: tile.getBoundingClientRect().height,
      label: at("[data-kpi-label]"),
      line: at("[data-line-chart]"),
      breakdown: at("[data-kpi-breakdown]"),
      open:
        tile
          .querySelector("[data-kpi-breakdown] > div")
          ?.getBoundingClientRect().height ?? 0,
    };
  });

it("pushes nothing to the foot of a tile whose breakdown is open", async () => {
  const page = await openPage(1920, "?case=unfolded");
  try {
    await page.locator("[data-breakdown-toggle]").first().click();
    await page
      .locator("[data-kpi-breakdown][data-open] .kpi-parts")
      .first()
      .waitFor();
    await page.waitForFunction(UNFOLDED);
    const tiles = await page.evaluate(UNFOLDED_TILES);
    await sheets(page, true);
    const plain = await page.evaluate(UNFOLDED_TILES);
    expect(tiles).toHaveLength(2);
    // The lists differ in length: a line of words and a list of parts.
    const [first, second] = plain;
    expect((second?.open ?? 0) - (first?.open ?? 0)).toBeGreaterThan(20);
    for (const [index, tile] of tiles.entries()) {
      const was = plain[index];
      expect(Math.abs(tile.label - (was?.label ?? NaN))).toBeLessThan(1);
      expect(Math.abs(tile.line - (was?.line ?? NaN))).toBeLessThan(1);
      expect(Math.abs(tile.breakdown - (was?.breakdown ?? NaN))).toBeLessThan(
        1,
      );
    }
  } finally {
    await page.close();
  }
}, 90_000);

it("keeps a statement a grid and stretches its frame to the row's foot", async () => {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({
    viewport: { width: 1920, height: 1200 },
  });
  try {
    await page.goto(vite.origin + "/row-height-blocks");
    for (const selector of READY["/row-height-blocks"])
      await page.locator(selector).first().waitFor({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const read = () =>
      page.evaluate(() => {
        const block = document.querySelector(".mb-pl-block");
        const frame = block?.querySelector(".mb-pl-frame");
        const tools = block?.querySelector(".mb-pl-tools");
        const cell = block?.closest("[data-block]");
        if (!block || !frame || !tools || !cell)
          throw new Error("No statement");
        return {
          display: getComputedStyle(block).display,
          frame: frame.getBoundingClientRect().height,
          tools: tools.getBoundingClientRect().height,
          foot:
            cell.getBoundingClientRect().bottom -
            frame.getBoundingClientRect().bottom,
        };
      });
    const stretched = await read();
    await sheets(page, true);
    const plain = await read();
    expect(stretched.display).toBe("grid");
    expect(plain.display).toBe("grid");
    // The frame grew to the cell's foot; the tools kept their height.
    expect(stretched.frame).toBeGreaterThan(plain.frame + 100);
    expect(Math.abs(stretched.foot)).toBeLessThan(1);
    expect(Math.abs(stretched.tools - plain.tools)).toBeLessThan(1);
  } finally {
    await page.close();
  }
}, 90_000);

/** One section's third-width cells, and the heading of its titled block. */
const HEADINGS = () =>
  [0, 1].map((index) => {
    const section = document.querySelectorAll(".report-section-blocks")[index];
    const title = section?.querySelector("[data-block-title]");
    const frame = section?.querySelector(".block-titled");
    const row = frame?.querySelector(".mb-kpi-row");
    const cells = [
      ...(section?.querySelectorAll(":scope > [data-block]") ?? []),
    ];
    if (!title || !frame || !row || cells.length !== 3)
      throw new Error("No titled tiles");
    const style = getComputedStyle(title);
    const cell = frame.closest("[data-block]");
    return {
      // The text's own height, without the padding the joined frame gives it.
      height:
        title.getBoundingClientRect().height -
        parseFloat(style.paddingTop) -
        parseFloat(style.paddingBottom),
      lineHeight: parseFloat(style.lineHeight),
      clipped:
        title.scrollHeight > title.clientHeight + 1 ||
        title.scrollWidth > title.clientWidth + 1,
      textOverflow: style.textOverflow,
      whiteSpace: style.whiteSpace,
      // Each block's own height, with its cell let go of the row's.
      natural: cells.map((each) => {
        const cellBox = each as HTMLElement;
        cellBox.style.alignSelf = "start";
        const height = cellBox.getBoundingClientRect().height;
        cellBox.style.alignSelf = "";
        return height;
      }),
      frame: frame.getBoundingClientRect().height,
      // From the cell's foot to the row's, less the frame's own border.
      foot:
        (cell?.getBoundingClientRect().bottom ?? NaN) -
        row.getBoundingClientRect().bottom -
        parseFloat(getComputedStyle(frame).borderBottomWidth),
    };
  });

for (const layout of ["joined", "separate"] as const)
  for (const width of [1920, 1024])
    it(`keeps a short tile heading whole beside other blocks, ${layout} at ${String(width)} px`, async () => {
      const page = await openPage(width, `?case=headings&layout=${layout}`);
      try {
        const stretched = await page.evaluate(HEADINGS);
        await sheets(page, true);
        const plain = await page.evaluate(HEADINGS);
        for (const [index, now] of stretched.entries()) {
          const was = plain[index];
          // No cut and no ellipsis, and as high as it is without the rule.
          expect(now.clipped).toBe(false);
          expect(now.textOverflow).toBe("clip");
          expect(now.whiteSpace).toBe("normal");
          // A heading of the longest length, 32 characters with its (?): one
          // line at full width; in a third of a narrow screen it wraps to two
          // lines and is still whole.
          if (width === 1920) {
            expect(now.height).toBeLessThan(now.lineHeight * 1.5);
          } else {
            expect(now.height).toBeGreaterThan(now.lineHeight * 1.5);
            expect(now.height).toBeLessThan(now.lineHeight * 2.5);
          }
          expect(Math.abs(now.height - (was?.height ?? NaN))).toBeLessThan(1);
          // The tiles reach the foot of their cell.
          expect(Math.abs(now.foot)).toBeLessThan(1);
        }
        if (width === 1920) {
          const [beside, tallest] = [stretched[0], stretched[1]];
          // Beside a taller trend: the tiles grew to the trend's height.
          expect(plain[0]?.natural[1]).toBeGreaterThan(
            (plain[0]?.natural[0] ?? NaN) + 20,
          );
          expect(beside?.frame).toBeGreaterThan((plain[0]?.frame ?? NaN) + 20);
          // As the tallest block: it does not grow, the others do.
          expect(plain[1]?.natural[0]).toBeGreaterThan(
            (plain[1]?.natural[1] ?? NaN) + 20,
          );
          expect(
            Math.abs((tallest?.frame ?? NaN) - (plain[1]?.frame ?? NaN)),
          ).toBeLessThan(1);
        }
      } finally {
        await page.close();
      }
    }, 90_000);

/** A titled row's frame, heading and tiles, from the frame's top left. */
const LOOK = (section: number) => {
  const cell = document
    .querySelectorAll(".report-section-blocks")
    [section]?.querySelector("[data-block]:has(> .block-titled)");
  const frame = cell?.querySelector(":scope > .block-titled");
  const row = frame?.querySelector(":scope > .mb-kpi-row");
  const heading = frame?.firstElementChild;
  if (!cell || !frame || !row || !heading) throw new Error("No titled tiles");
  // The markup before the heading moved out: the heading is the row's first line.
  const old = document.createElement("div");
  old.className = "mb-kpi-row";
  old.setAttribute("data-layout", frame.getAttribute("data-layout") ?? "");
  old.append(
    heading.cloneNode(true),
    ...[...row.children].map((child) => child.cloneNode(true)),
  );
  cell.append(old);
  const read = (box: Element, from: Element) => {
    const rect = box.getBoundingClientRect();
    const origin = from.getBoundingClientRect();
    return [
      rect.left - origin.left,
      rect.top - origin.top,
      rect.width,
      rect.height,
    ];
  };
  const frameOf = (element: Element) => {
    const style = getComputedStyle(element);
    return {
      border: [
        style.borderTopWidth,
        style.borderTopStyle,
        style.borderTopColor,
      ],
      radius: style.borderTopLeftRadius,
      background: style.backgroundColor,
      shadow: style.boxShadow,
      overflow: style.overflowX,
      padding: style.padding,
      gap: [style.rowGap, style.columnGap],
    };
  };
  const boxes = (outer: Element, line: Element, tiles: Element) => ({
    frame: frameOf(outer),
    all: read(outer, outer),
    heading: read(line, outer),
    tiles: [...tiles.querySelectorAll(":scope > .mb-kpi")].map((tile) =>
      read(tile, outer),
    ),
  });
  // Where the heading's text and the first tile's label start, from the frame.
  const textLeft = (element: Element | null) =>
    element
      ? element.getBoundingClientRect().left +
        parseFloat(getComputedStyle(element).paddingLeft) -
        frame.getBoundingClientRect().left
      : NaN;
  const now = {
    ...boxes(frame, heading, row),
    headingText: textLeft(heading),
    firstLabel:
      (row.querySelector(".mb-kpi-label")?.getBoundingClientRect().left ??
        NaN) - frame.getBoundingClientRect().left,
  };
  const was = boxes(old, old.firstElementChild ?? old, old);
  old.remove();
  return { now, was };
};

for (const layout of ["joined", "separate"] as const)
  it(`draws a titled row of tiles as the ${layout} look always did`, async () => {
    const page = await openPage(1920, `?case=headings&layout=${layout}`);
    try {
      await sheets(page, true);
      for (const section of [0, 1]) {
        const { now, was } = await page.evaluate(LOOK, section);
        // Border, radius, background, shadow, padding and gap are the old row's.
        expect(now.frame).toEqual(was.frame);
        if (layout === "joined") {
          expect(now.frame.border[0]).toBe("1px");
          expect(now.frame.gap).toEqual(["0px", "0px"]);
        }
        if (layout === "joined") {
          // The heading starts where the first tile's label does, inside the
          // frame; the tiles keep their places across, a heading's padding lower.
          expect(Math.abs(now.headingText - now.firstLabel)).toBeLessThan(1);
          expect(now.headingText).toBeGreaterThan(4);
          const lower = (now.tiles[0]?.[1] ?? NaN) - (was.tiles[0]?.[1] ?? NaN);
          expect(lower).toBeGreaterThan(4);
          expect(now.tiles.length).toBe(was.tiles.length);
          for (const [index, tile] of now.tiles.entries()) {
            const old = was.tiles[index] ?? [];
            expect(Math.abs((tile[0] ?? NaN) - (old[0] ?? NaN))).toBeLessThan(
              1,
            );
            expect(
              Math.abs((tile[1] ?? NaN) - (old[1] ?? NaN) - lower),
            ).toBeLessThan(1);
            expect(Math.abs((tile[2] ?? NaN) - (old[2] ?? NaN))).toBeLessThan(
              1,
            );
          }
          continue;
        }
        // So are the frame's size and where the heading and each tile lie.
        for (const [at, value] of now.all.entries())
          expect(Math.abs(value - (was.all[at] ?? NaN))).toBeLessThan(1);
        for (const [at, value] of now.heading.entries())
          expect(Math.abs(value - (was.heading[at] ?? NaN))).toBeLessThan(1);
        expect(now.tiles.length).toBe(was.tiles.length);
        for (const [index, tile] of now.tiles.entries())
          for (const [at, value] of tile.entries())
            expect(
              Math.abs(value - (was.tiles[index]?.[at] ?? NaN)),
            ).toBeLessThan(1);
      }
    } finally {
      await page.close();
    }
  }, 90_000);

it("starts a full-width joined row's heading where its first tile's label does", async () => {
  const page = await openPage(1920, "?case=dashboard&layout=joined");
  try {
    const found = await page.evaluate(() => {
      const heading = document.querySelector(
        ".dashboard-metrics [data-block-title]",
      );
      const label = document.querySelector(".dashboard-metrics .mb-kpi-label");
      if (!heading || !label) throw new Error("No dashboard tiles");
      const textBox = (element: Element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect();
      };
      const hint = heading.parentElement?.querySelector("button");
      const row = document.querySelector(".dashboard-metrics");
      if (!hint || !row) throw new Error("No hint beside the heading");
      const text = textBox(heading);
      const icon = hint.getBoundingClientRect();
      return {
        headingText: text.left,
        labelText: textBox(label).left,
        lines: textBox(heading).height,
        middles: [text.top + text.height / 2, icon.top + icon.height / 2],
        overflow: getComputedStyle(row).overflow,
      };
    });
    // The heading's text starts where the tiles' labels do, padded once.
    expect(Math.abs(found.headingText - found.labelText)).toBeLessThan(1);
    expect(found.lines).toBeLessThan(30);
    // The (?) stands on the heading's line.
    expect(
      Math.abs((found.middles[0] ?? 0) - (found.middles[1] ?? 99)),
    ).toBeLessThan(2);
    // The frame's round corners cut the square tiles inside it.
    expect(found.overflow).toBe("hidden");
  } finally {
    await page.close();
  }
}, 90_000);

it("keeps the line of a tile with no breakdown level with its unfolded neighbour", async () => {
  const page = await openPage(1920, "?case=mixed");
  try {
    await page.locator("[data-breakdown-toggle]").first().click();
    await page
      .locator("[data-kpi-breakdown][data-open] .kpi-parts")
      .first()
      .waitFor();
    await page.waitForFunction(UNFOLDED);
    const tiles = await page.evaluate(UNFOLDED_TILES);
    await sheets(page, true);
    const plain = await page.evaluate(UNFOLDED_TILES);
    expect(tiles).toHaveLength(2);
    // The first tile has no breakdown and the second an open list.
    expect(tiles[0]?.breakdown).toBeNaN();
    expect(plain[1]?.open).toBeGreaterThan(20);
    for (const [index, tile] of tiles.entries()) {
      const was = plain[index];
      expect(Math.abs(tile.label - (was?.label ?? NaN))).toBeLessThan(1);
      expect(Math.abs(tile.line - (was?.line ?? NaN))).toBeLessThan(1);
    }
    expect(
      Math.abs((tiles[0]?.line ?? NaN) - (tiles[1]?.line ?? NaN)),
    ).toBeLessThan(1);
  } finally {
    await page.close();
  }
}, 90_000);

/**
 * The page wears the scheme and every trend on it is drawn in that scheme's
 * gridline colour: the theme's attribute is set, and each trend has a
 * stroke equal to --mb-chart-grid as that scheme gives it, and no colour is
 * still changing.
 */
const CHARTS_DRAWN = (scheme: string) => {
  const root = document.documentElement;
  if (root.getAttribute("data-theme") !== scheme) return false;
  if (root.classList.contains("dark") !== (scheme === "dark")) return false;
  // The colour changes of the switch have ended (a spinner's loop is no transition).
  if (document.getAnimations().some((each) => each instanceof CSSTransition))
    return false;
  const colour = (value: string) => {
    const probe = document.createElement("i");
    probe.style.color = value;
    document.body.append(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  };
  const grid = colour(
    getComputedStyle(root).getPropertyValue("--mb-chart-grid").trim(),
  );
  // Trends have gridlines; the tiles' sparklines have none.
  const charts = [
    ...document.querySelectorAll("[data-block=trend] [data-line-chart] svg"),
  ];
  return charts.every((chart) =>
    [...chart.querySelectorAll("path, line")].some(
      (each) => getComputedStyle(each).stroke === grid,
    ),
  );
};

// Pictures of the real blocks, taken when ROW_HEIGHT_PICTURES names a folder.
const pictures = process.env.ROW_HEIGHT_PICTURES;
it.skipIf(pictures === undefined)(
  "draws the pages at 1920 and 375 px, light and dark",
  async () => {
    if (!browser || !vite || pictures === undefined)
      throw new Error("Browser setup incomplete");
    mkdirSync(pictures, { recursive: true });
    const subjects = [
      ...(["/row-height-page", "/row-height-blocks"] as const).map((path) => ({
        path: path,
        name: path.slice(12),
        ready: READY[path],
      })),
      {
        path: "/row-height-page?case=dashboard&layout=joined",
        name: "dashboard-joined",
        ready: ["[data-kpi-tile] svg"],
      },
      ...(["separate", "joined"] as const).map((layout) => ({
        path: `/row-height-page?case=headings&layout=${layout}`,
        name: layout,
        ready: READY["/row-height-page"].slice(0, 2),
      })),
    ];
    for (const subject of subjects)
      for (const width of [1920, 375])
        for (const scheme of ["light", "dark"] as const) {
          const page = await browser.newPage({
            viewport: { width, height: 900 },
            colorScheme: scheme,
          });
          try {
            await page.goto(vite.origin + subject.path);
            for (const selector of subject.ready)
              await page.locator(selector).first().waitFor({ timeout: 30_000 });
            // The theme changes as a reader's switch changes it, through the
            // app's own theme, so every chart redraws in that theme's colours.
            // A string, so the test runner does not rewrite the page's import.
            await page.evaluate(
              `import("/src/shell/theme.ts").then((shell) => { shell.chooseTheme(${JSON.stringify(scheme)}); return document.fonts.ready; }).then(() => undefined)`,
            );
            await page.waitForFunction(CHARTS_DRAWN, scheme, {
              timeout: 30_000,
            });
            await page.screenshot({
              path: `${pictures}/${subject.name}-${String(width)}-${scheme}.png`,
              fullPage: true,
            });
            // The joined look without the row-height stylesheet, to compare.
            if (
              subject.name === "joined" &&
              width === 1920 &&
              scheme === "light"
            ) {
              await sheets(page, true);
              await page.screenshot({
                path: `${pictures}/joined-nostyle-1920-light.png`,
                fullPage: true,
              });
            }
          } finally {
            await page.close();
          }
        }
  },
  480_000,
);
