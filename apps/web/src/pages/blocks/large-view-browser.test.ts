// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreLook, corePalettes } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// A report's tables and their large view, laid out by a real browser: jsdom
// measures nothing, so only this says which columns a narrow block keeps and
// that nothing scrolls sideways. With MB_SHOTS_DIR set, every width is shot
// in light and dark.
const path = "/large-view-test";
const SHOTS = process.env["MB_SHOTS_DIR"];
const WIDTHS = [1920, 1280, 768, 375] as const;
const TABLES = "trend.0.0.view=table&trend.0.1.view=table&trend.4.0.view=table";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const palette = corePalettes()["harbor"];
  if (palette === undefined) throw new Error("No harbor palette");
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${palette}\n${coreLook()}</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/large-view.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "large-view-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(path, html).then((page) => {
          response.end(page);
        }, next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

/** The page at a width, with every request it sends to the api. */
async function open(width: number, search = "", dark = false) {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: width < 640 ? 812 : 1000 },
  });
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) reads.push(pathname);
  });
  await page.goto(`${vite.origin}${path}?${search}`);
  if (!search.includes("export="))
    await page.locator("[data-block=profit_and_loss] table").waitFor();
  await page.locator("[data-block] table").last().waitFor();
  if (dark)
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
    });
  return { page, reads };
}

/** A block's table: whether it draws rows as rows, its shown headings and its spare room. */
const layout = (page: Page, block: string, index = 0) =>
  page
    .locator(`[data-block=${block}]`)
    .nth(index)
    .evaluate((host) => {
      const table = host.querySelector("table");
      const frame = host.querySelector(".table-frame");
      const row = table?.querySelector("tbody tr");
      if (!table || !frame || !row) throw new Error("No table");
      return {
        rows: getComputedStyle(row).display === "table-row",
        heads: [...table.querySelectorAll("thead th")]
          .filter((cell) => cell.getClientRects().length > 0)
          .map((cell) => cell.textContent),
        over: frame.scrollWidth - frame.clientWidth,
      };
    });
async function shoot(page: Page, name: string, fullPage = false) {
  if (SHOTS === undefined) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage });
}

describe.each(WIDTHS)("report tables at %i px", (width) => {
  it("draws rows as rows with no sideways scroll, and as cards on a phone", async () => {
    const { page } = await open(width, TABLES);
    try {
      const phone = width < 640;
      for (const [block, index] of [
        ["trend", 0],
        ["trend", 2],
        ["table", 0],
        ["table", 1],
        ["table", 2],
        ["table", 3],
      ] as const) {
        const found = await layout(page, block, index);
        const what = `${block} ${String(index)}`;
        expect(found.rows, what).toBe(!phone);
        expect(found.over, what).toBeLessThanOrEqual(0);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    } finally {
      await page.close();
    }
  }, 60_000);
});

describe.each(WIDTHS)("a block's large view at %i px", (width) => {
  it("holds every column inside the window, with one place to scroll", async () => {
    const { page } = await open(width, TABLES);
    try {
      for (const [index, rows] of [
        [0, "few"],
        [2, "many"],
      ] as const) {
        await page
          .locator("[data-block=table]")
          .nth(index)
          .getByRole("button", { name: "View large" })
          .click();
        const found = await page
          .locator("dialog[data-side-sheet]")
          .evaluate((dialog) => {
            const frame = dialog.querySelector(".table-frame");
            const body = dialog.querySelector(".large-view")?.parentElement;
            if (!frame || !body) throw new Error("No large table");
            return {
              away: dialog.querySelectorAll("[data-away]").length,
              bottom: dialog.getBoundingClientRect().bottom,
              height: dialog.clientHeight,
              frame: frame.scrollHeight > frame.clientHeight + 1,
              body: body.scrollHeight > body.clientHeight + 1,
            };
          });
        const what = `${rows} rows`;
        expect(found.away, what).toBe(0);
        expect(found.bottom, what).toBeLessThanOrEqual(
          page.viewportSize()?.height ?? 0,
        );
        expect(found.body, what).toBe(false);
        expect(found.frame, what).toBe(rows === "many");
        // A short table opens a short dialog, the whole screen on a phone.
        if (rows === "few" && width >= 640)
          expect(found.height, what).toBeLessThan(700);
        await page.keyboard.press("Escape");
      }
    } finally {
      await page.close();
    }
  }, 60_000);
});

it("keeps a phone card's amount beside its bar inside the card, whatever the words around it", async () => {
  const { page } = await open(375, TABLES);
  try {
    const found = await page
      .locator("tr.data-row:has([data-bar-amount])")
      .first()
      .evaluate((row) => {
        const amount = row.querySelector("[data-bar-amount] > :last-child");
        const title = row.querySelector(".data-title");
        if (!amount || !title) throw new Error("No amount beside a bar");
        const room = () => {
          const padding = Number.parseFloat(getComputedStyle(row).paddingRight);
          return {
            over:
              amount.getBoundingClientRect().right -
              (row.getBoundingClientRect().right - padding),
            page: document.documentElement.scrollWidth,
          };
        };
        amount.textContent = "€2,001,422.49";
        row
          .querySelector(".data-cell:not(:has([data-bar-amount]))")
          ?.setAttribute(
            "data-label",
            "Total net sales before refunds excl VAT",
          );
        const heading = room();
        title.textContent = `https://example.com/${"landing".repeat(10)}`;
        return [heading, room()];
      });
    for (const { over, page: wide } of found) {
      expect(over).toBeLessThanOrEqual(0.5);
      expect(wide).toBeLessThanOrEqual(375);
    }
  } finally {
    await page.close();
  }
}, 60_000);

it("presents every value of a table that has no room, without View large", async () => {
  // Wider than a card list turns into a table, narrower than its columns.
  const { page } = await open(1040, "export=present&step=3");
  try {
    const found = await page
      .locator("[data-block=table] [data-cards]")
      .evaluate((list) => {
        const room = list.getBoundingClientRect();
        const cells = [
          ...list.querySelectorAll("tbody tr:first-child > *"),
        ].map((cell) => cell.getBoundingClientRect());
        return {
          cells: cells.filter((cell) => cell.width > 0).length,
          over: Math.max(...cells.map((cell) => cell.right)) - room.right,
        };
      });
    expect(found.cells).toBe(10);
    expect(found.over).toBeLessThanOrEqual(0);
    expect(await page.getByRole("button", { name: "View large" }).count()).toBe(
      0,
    );
    if (SHOTS) await shoot(page, "present-1040");
  } finally {
    await page.close();
  }
}, 60_000);

if (SHOTS !== undefined)
  it("shoots every width, in light and dark", async () => {
    for (const width of WIDTHS)
      for (const dark of [false, true]) {
        const name = `${String(width)}-${dark ? "dark" : "light"}`;
        const { page } = await open(width, TABLES, dark);
        await shoot(page, `page-${name}`, true);
        const buttons = page.getByRole("button", { name: "View large" });
        const count = await buttons.count();
        for (let index = 0; index < count; index += 1) {
          await buttons.nth(index).click();
          await page.locator("dialog[data-side-sheet]").waitFor();
          await page.waitForTimeout(300);
          await shoot(page, `large-${String(index)}-${name}`);
          await page.keyboard.press("Escape");
        }
        await page.close();
        const chart = await open(width, "", dark);
        await chart.page
          .getByRole("button", { name: "View large" })
          .first()
          .click();
        await chart.page
          .locator("dialog[data-side-sheet] svg path")
          .first()
          .waitFor();
        await chart.page.waitForTimeout(300);
        await shoot(chart.page, `large-chart-${name}`);
        await chart.page.close();
      }
  }, 300_000);
