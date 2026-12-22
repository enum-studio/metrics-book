// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../../shell/test-palettes";
import { startTestVite } from "../../../test-vite-server";

// A pivot narrower than 30rem lists each row's values instead of scrolling
// sideways; a wide one keeps its grid. Only a real browser lays them out.
const path = "/pivot-narrow-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head>${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/pivot/pivot-narrow.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "pivot-narrow-test",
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

async function open(width: number, dark = false): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    colorScheme: dark ? "dark" : "light",
  });
  await page.goto(`${vite.origin}${path}`);
  if (dark)
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
    });
  await page.locator("[data-frame=wide] .mb-pivot table").waitFor();
  return page;
}

it.each([
  [375, false],
  [375, true],
])(
  "lists each row's values in a phone-wide pivot at %i px, dark %s, with nothing sideways",
  async (width, dark) => {
    const page = await open(width, dark);
    const pivot = page.locator("[data-frame=narrow] .mb-pivot");
    const layout = await pivot.evaluate((element) => {
      const row = element.querySelector("tbody tr");
      const cells = [...(row?.querySelectorAll("td") ?? [])];
      const heading = element.querySelector("thead");
      const name = row?.querySelector("th");
      return {
        sideways: element.scrollWidth > element.clientWidth,
        row: row && getComputedStyle(row).display,
        cell: cells[0] && getComputedStyle(cells[0]).display,
        // Every cell on a line of its own, its column's name beside it.
        lines: new Set(cells.map((cell) => cell.getBoundingClientRect().top))
          .size,
        cells: cells.length,
        column: cells[0]?.dataset.label,
        // The name drawn beside the value is the cell's own column's.
        named:
          cells[0] !== undefined &&
          getComputedStyle(cells[0], "::before").content.includes(
            `"${cells[0].dataset.label ?? ""}"`,
          ),
        // The column's name is a size under its value, so it reads as a label.
        smaller:
          cells[0] !== undefined &&
          parseFloat(getComputedStyle(cells[0], "::before").fontSize) <
            parseFloat(getComputedStyle(cells[0]).fontSize),
        // The row's name runs the full width, with no rule beside it.
        edge: name && getComputedStyle(name).borderRightWidth,
        // The header stays for a screen reader, out of sight.
        header: heading && heading.getBoundingClientRect().height,
      };
    });
    expect(layout).toEqual({
      sideways: false,
      row: "block",
      cell: "flex",
      lines: 13,
      cells: 13,
      column: expect.stringMatching(/^[A-Z][a-z]+$/) as unknown,
      named: true,
      smaller: true,
      edge: "0px",
      header: 1,
    });
    // Each value keeps its heat: the highest and lowest grounds differ.
    const ground = (step: string) =>
      pivot
        .locator(`td[data-step="${step}"]`)
        .first()
        .evaluate((cell) => getComputedStyle(cell).backgroundColor);
    expect(await ground("6")).not.toBe(await ground("0"));
    // The empty January cell still says so, and the totals list closes it.
    expect(await pivot.locator('tbody td[aria-label="No value"]').count()).toBe(
      1,
    );
    expect(await pivot.locator("tfoot td").count()).toBe(13);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.close();
  },
  60_000,
);

it("keeps the grid in a wide pivot, its row names held as it scrolls", async () => {
  const page = await open(1280);
  const pivot = page.locator("[data-frame=wide] .mb-pivot");
  const layout = await pivot.evaluate((element) => {
    const heading = element.querySelector("tbody th");
    const cell = element.querySelector("tbody td");
    return {
      cell: cell && getComputedStyle(cell).display,
      held: heading && getComputedStyle(heading).position,
      label: cell && getComputedStyle(cell, "::before").content,
      rows: element.querySelectorAll("tbody tr").length,
    };
  });
  expect(layout).toEqual({
    cell: "table-cell",
    held: "sticky",
    label: "none",
    rows: 3,
  });
  // The narrow frame lists its rows on a wide screen too: the pivot's own
  // width decides, as in a map's panel, not the screen's.
  expect(
    await page
      .locator("[data-frame=narrow] .mb-pivot tbody td")
      .first()
      .evaluate((cell) => getComputedStyle(cell).display),
  ).toBe("flex");
  await page.close();
}, 60_000);

it("scrolls a grid too wide for its card inside the card, never the page", async () => {
  const page = await open(700);
  const pivot = page.locator("[data-frame=wide] .mb-pivot");
  // The hidden full numbers are there, and the grid is wider than its card.
  expect(await pivot.locator("td .sr-only").count()).toBeGreaterThan(30);
  expect(
    await pivot.evaluate((box) => box.scrollWidth - box.clientWidth),
  ).toBeGreaterThan(100);
  expect(
    await page.evaluate(() => {
      const { scrollWidth, clientWidth } = document.documentElement;
      return scrollWidth - clientWidth;
    }),
  ).toBe(0);
  await page.close();
}, 60_000);
