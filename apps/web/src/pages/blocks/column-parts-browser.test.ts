// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";
import { partEnds } from "./column-parts";

// A PDF left out every month of a statement and a slide hid the later ones
// under its Total. Only a real browser lays the columns out.
const path = "/column-parts-test";
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head>${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/column-parts.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "column-parts-test",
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

/** What each table of a block shows: its name, its columns in sight, and whether it needs scrolling. */
async function tables(
  block: string,
  width: number,
  file: boolean,
  wider?: number,
) {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    // A file is laid out for paper too, where print's own rules join.
    if (file && width < 1000) await page.emulateMedia({ media: "print" });
    await page.goto(`${vite.origin}${path}${file ? "?file" : ""}`);
    await page.locator(`[data-block=${block}] table`).first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    // A print lays the page out wider when another block is too wide for it.
    if (wider !== undefined)
      await page.setViewportSize({ width: wider, height: 900 });
    return await page
      .locator(`[data-block=${block}] table`)
      .evaluateAll((found) =>
        found.map((table) => {
          const frame = table.parentElement?.getBoundingClientRect();
          const cells = [...table.querySelectorAll("thead th")].slice(1);
          return {
            name: table
              .closest("[data-column-part]")
              ?.getAttribute("data-column-part"),
            columns: cells
              .filter((cell) => {
                const box = cell.getBoundingClientRect();
                return box.width > 0 && box.right <= (frame?.right ?? 0) + 1;
              })
              .map((cell) => cell.textContent.trim()),
            rows: [...table.querySelectorAll("tbody th[scope=row]")].map(
              (cell) => cell.textContent.trim(),
            ),
            cut: table
              .closest("[data-block]")
              ?.querySelector("[data-pivot-cut]")?.textContent,
            wide: table.getBoundingClientRect().width > (frame?.width ?? 0) + 1,
          };
        }),
      );
  } finally {
    await page.close();
  }
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sept Oct Nov Dec"
  .split(" ")
  .map((month) => `${month} 2025`);
const BRANDS = Array.from(
  { length: 30 },
  (_, at) => `Brand number ${String(at + 1)}`,
);
const CLOSING = ["% of net sales", "vs last year"];

// A slide's window, an A4 sheet's, the same laid out wider, and half a slide.
it.each([
  [1280, undefined],
  [794, undefined],
  [794, 1030],
  [640, undefined],
])(
  "draws every month and brand of a file %i px wide (printed at %s), each part with its names and Total",
  async (width, wider) => {
    for (const [block, all, total, closing] of [
      ["profit_and_loss", MONTHS, "Total, all months", CLOSING],
      ["pivot", BRANDS, "Total, all 32 columns", []],
    ] as const) {
      const parts = await tables(block, width, true, wider);
      expect(parts.length).toBeGreaterThan(1);
      const shown = parts.map(({ columns }) =>
        columns.filter((column) => all.includes(column)),
      );
      expect(shown.flat()).toEqual(all);
      parts.forEach((part, index) => {
        expect(part.wide).toBe(false);
        expect(part.rows).toEqual(parts[0]?.rows);
        expect(part.rows.length).toBeGreaterThan(1);
        const last = index === parts.length - 1;
        expect(part.columns).toEqual([
          ...(shown[index] ?? []),
          total,
          ...(last ? closing : []),
        ]);
        expect(part.name).toContain(
          `part ${String(index + 1)} of ${String(parts.length)}`,
        );
        expect(part.name).toContain(shown[index]?.[0]);
        expect(part.name).toContain(shown[index]?.at(-1));
      });
    }
  },
);

it("says in a file which columns of a pivot its page leaves out", async () => {
  for (const { cut } of await tables("pivot", 794, true))
    expect(cut).toContain("the first 30 of 32 columns");
});

// Its parts would not add up to anything, so a table is drawn smaller instead.
it.each([
  [794, undefined],
  [794, 1030],
])(
  "fits a table of 21 columns on paper %i px wide (printed at %s)",
  async (width, wider) => {
    const [table, ...others] = await tables("table", width, true, wider);
    expect(others).toEqual([]);
    expect(table?.wide).toBe(false);
    expect(table?.columns).toHaveLength(20);
  },
);

it("keeps one table on a screen, whose columns scroll", async () => {
  for (const block of ["profit_and_loss", "pivot"]) {
    const [table, ...others] = await tables(block, 1280, false);
    expect(others).toEqual([]);
    expect(table?.name).toBeUndefined();
    expect(table?.wide).toBe(true);
    expect(table?.columns).not.toContain("Total, all months");
  }
});

it("spreads the columns evenly over the fewest parts that hold them", () => {
  const year = Array.from({ length: 12 }, () => 80);
  expect(partEnds(year, 2000)).toEqual([12]);
  expect(partEnds(year, 700)).toEqual([6, 12]);
  // The last column carries the closing ones, so it needs more room.
  expect(partEnds([...year.slice(1), 300], 700)).toEqual([6, 12]);
  // A column wider than its place still has a part of its own.
  expect(partEnds([900, 80, 80], 700)).toEqual([1, 3]);
});
