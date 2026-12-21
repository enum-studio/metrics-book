// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// A table drawn by a script, in a real browser: the table keeps its own
// frame, the script draws the rows in the table's order, writes each number
// with mb.format, and draws only what adds up as bars. With MB_SHOTS_DIR set,
// it is shot at 1920 and 375, in light and dark.
const path = "/drawn-table-test";
const SHOTS = process.env["MB_SHOTS_DIR"];

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/drawn-table.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "drawn-table-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/report-frame") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.split("?")[0] === path) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(path, html).then((page) => {
            response.end(page);
          }, next);
        } else next();
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

async function open(width: number, search = "", dark = false) {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: width < 640 ? 812 : 1000 },
  });
  await page.goto(`${vite.origin}${path}${search}`);
  if (dark)
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
    });
  return page;
}

/** The drawing's own document, two frames down. */
const drawing = (page: Page) =>
  page.frameLocator("[data-block=table] iframe").frameLocator("iframe");

const rowsDrawn = (page: Page) =>
  drawing(page)
    .locator("[data-row]")
    .evaluateAll((rows) =>
      rows.map((row) => [
        row.querySelector("div")?.textContent,
        row.textContent,
      ]),
    );

/** Waits for the drawing's rows; the first load of the app's modules is slow. */
async function drawn(page: Page, count = 6) {
  try {
    await expect
      .poll(async () => (await rowsDrawn(page)).length, { timeout: 90_000 })
      .toBe(count);
  } catch (error) {
    const text = await page.locator("body").innerText();
    console.log(
      "page shows:",
      text.replaceAll("\n", " | ").slice(-700),
      String(await page.locator("iframe").count()),
      "frames",
    );
    throw error;
  }
}

it("draws the table's rows in its order, each number as the table writes it", async () => {
  const page = await open(1280);
  await drawn(page);
  const rows = (await rowsDrawn(page)).map(([name]) => name);
  // A metric opens high to low.
  expect(rows).toEqual([
    "Amber Lane",
    "Birch & Co",
    "Cedar Yard",
    "Dune Trading House",
    "Elm Street",
    "Fjord Supply",
  ]);
  const [first] = await rowsDrawn(page);
  // The lead figure is written in its format; the rate and the average, which
  // add up to nothing, are words, headed by their names.
  expect(first?.[1]).toContain("€184,200");
  expect(first?.[1]).toContain("Return rate 4.1%");
  expect(first?.[1]).toContain("Average order value €76.40");
  expect(
    await drawing(page)
      .locator("[data-row] span")
      .first()
      .getAttribute("title"),
  ).toBe("What shops sold after returns, without VAT.");
  await page.close();
}, 120_000);

it("draws the reader's sort, in the table's order", async () => {
  const page = await open(
    1280,
    "?table.0.0.sort=return_rate&table.0.0.direction=desc",
  );
  await drawn(page);
  expect((await rowsDrawn(page)).map(([name]) => name)[0]).toBe("Fjord Supply");
  await expect
    .poll(() => drawing(page).locator("body").getAttribute("data-sorted"), {
      timeout: 30_000,
    })
    .toBe("return_rate desc");
  await page.close();
}, 120_000);

it("draws a sort, a search and a filter's wait in the same document, at the same height", async () => {
  const page = await open(1280);
  await drawn(page);
  const inner = page
    .frames()
    .find((frame) => frame.parentFrame()?.parentFrame() != null);
  if (inner === undefined) throw new Error("No drawing frame");
  const started = () =>
    inner.evaluate((): unknown => Reflect.get(window, "started"));
  expect(await started()).toBe(1);
  await page
    .getByRole("combobox", { name: "Sort rows" })
    .selectOption("orders");
  await expect
    .poll(async () => (await rowsDrawn(page)).map(([name]) => name)[0])
    .toBe("Fjord Supply");
  await page.getByRole("searchbox", { name: "Search rows" }).fill("dune");
  await expect.poll(async () => (await rowsDrawn(page)).length).toBe(1);
  await page.getByRole("searchbox", { name: "Search rows" }).fill("");
  await expect.poll(async () => (await rowsDrawn(page)).length).toBe(6);
  const frame = page.locator("[data-block=table] iframe");
  const height = () => frame.evaluate((each) => each.style.height);
  const before = await height();
  // The answer under the new filter never comes here: the last one stays.
  await page.evaluate(async () => {
    await (Reflect.get(window, "otherPeriod") as () => Promise<void>)();
  });
  await page.locator("[data-table-stale]").waitFor();
  expect((await rowsDrawn(page)).length).toBe(6);
  expect(await height()).toBe(before);
  // One document drew it all.
  expect(await started()).toBe(1);
  await page.close();
}, 120_000);

it.skipIf(SHOTS === undefined)(
  "is shot at 1920 and 375, in light and dark",
  async () => {
    if (SHOTS === undefined) return;
    await mkdir(SHOTS, { recursive: true });
    for (const width of [1920, 375])
      for (const dark of [false, true]) {
        const page = await open(width, "", dark);
        await drawn(page);
        // The frame takes the height of what it drew before the picture.
        await page.waitForTimeout(2000);
        await page.screenshot({
          path: join(
            SHOTS,
            `drawn-table-${String(width)}-${dark ? "dark" : "light"}.png`,
          ),
          fullPage: true,
        });
        await page.close();
      }
  },
  120_000,
);
