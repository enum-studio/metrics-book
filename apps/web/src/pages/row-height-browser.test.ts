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
} as const;
beforeAll(async () => {
  vite = await startTestVite({
    name: "row-height-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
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

it("draws side by side cards at one height from 1024 px", async () => {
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
  "/row-height-blocks": ["[data-block=waterfall] .mb-card", ".mb-pivot-frame"],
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
          [...document.querySelectorAll("[data-block] > .mb-kpi-row")].map(
            (card) =>
              (card.closest("[data-block]")?.getBoundingClientRect().bottom ??
                0) - card.getBoundingClientRect().bottom,
          ),
        );
        expect(gaps).toHaveLength(2);
        for (const gap of gaps) expect(Math.abs(gap)).toBeLessThan(1);
      }
    } finally {
      await page.close();
    }
  }, 90_000);
}

/** Opens the page of real blocks, ready, at 1920 px. */
async function openPage(width = 1920) {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({ viewport: { width, height: 1200 } });
  await page.goto(vite.origin + "/row-height-page");
  for (const selector of READY["/row-height-page"])
    await page.locator(selector).first().waitFor({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}
const sheets = (page: Awaited<ReturnType<typeof openPage>>, off: boolean) =>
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

// Pictures of the real blocks, taken when ROW_HEIGHT_PICTURES names a folder.
const pictures = process.env.ROW_HEIGHT_PICTURES;
it.skipIf(pictures === undefined)(
  "draws the pages at 1920 and 375 px, light and dark",
  async () => {
    if (!browser || !vite || pictures === undefined)
      throw new Error("Browser setup incomplete");
    mkdirSync(pictures, { recursive: true });
    for (const path of ["/row-height-page", "/row-height-blocks"] as const)
      for (const width of [1920, 375])
        for (const scheme of ["light", "dark"]) {
          const page = await browser.newPage({
            viewport: { width, height: 900 },
          });
          try {
            await page.goto(vite.origin + path);
            for (const selector of READY[path])
              await page.locator(selector).first().waitFor({ timeout: 30_000 });
            await page.evaluate((dark) => {
              document.documentElement.classList.toggle("dark", dark);
              return document.fonts.ready.then(() => undefined);
            }, scheme === "dark");
            await page.screenshot({
              path: `${pictures}/${path.slice(12)}-${String(width)}-${scheme}.png`,
              fullPage: true,
            });
          } finally {
            await page.close();
          }
        }
  },
  240_000,
);
