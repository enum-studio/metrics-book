// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// Tiles follow the week pointed at on a chart below them. Only a real browser
// lays them out, so only this says that the chart stays under the pointer.
const path = "/tiles-hover-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head>${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/tiles-hover.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "tiles-hover-test",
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
  // The page's code is compiled on its first visit, which no test should pay.
  const page = await browser.newPage();
  await page.goto(`${vite.origin}${path}`);
  await page.locator("[data-line-chart] svg").first().waitFor();
  await page.close();
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

// A tile's small line; the link's chevron is an svg too, hidden when wide.
const SPARK = "svg:not(.kpi-opens-mark)";

it.each([1280, 375])(
  "keeps the chart in place in a window %i px wide while the tiles show the week pointed at",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({
      viewport: { width, height: 2000 },
    });
    await page.goto(`${vite.origin}${path}`);
    const tiles = page.locator("[data-kpi-tile]");
    await tiles.locator(SPARK).nth(3).waitFor();
    const chart = page.locator("[data-block=trend] [data-line-chart]");
    await chart.locator("svg").waitFor();
    const layout = async () => ({
      chart: await chart.boundingBox(),
      tiles: await tiles.evaluateAll((all) =>
        all.map((tile) => tile.getBoundingClientRect().height),
      ),
    });
    const rest = await layout();
    if (rest.chart === null) throw new Error("No chart");

    // Halfway down the chart, inside the plot however many rows the legend
    // takes above it, and across the middle of the plot, which starts after
    // the axis labels and stops short of the chart's right edge, where the
    // last values are written.
    const y = rest.chart.y + rest.chart.height / 2;
    for (let step = 0; step <= 4; step += 1) {
      await page.mouse.move(
        rest.chart.x + rest.chart.width * (0.35 + step * 0.075),
        y,
      );
      await expect
        .poll(() => page.locator("[data-kpi-tile][data-at]").count())
        .toBe(5);
      expect(await layout()).toEqual(rest);
    }
    // The fourth tile's comparison is still being read.
    expect(await tiles.nth(3).innerText()).toMatch(/Week of \d+ \w+ \d{4}/u);
    await page.mouse.move(1, 1);
    await expect
      .poll(() => page.locator("[data-kpi-tile][data-at]").count())
      .toBe(0);
    expect(await layout()).toEqual(rest);
  },
  30_000,
);

it("makes a north star's long value smaller in a narrow tile, and cuts it in none", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  await page.goto(`${vite.origin}${path}#long`);
  const tile = page.locator("[data-kpi-tile][data-hero]");
  await tile.locator(SPARK).first().waitFor();
  const at = (width: number) =>
    tile.evaluate((element, px) => {
      if (!(element instanceof HTMLElement)) throw new Error("No tile");
      element.style.flex = "none";
      element.style.width = `${String(px)}px`;
      const value = element.querySelector<HTMLElement>("[data-kpi-value]");
      if (value === null) throw new Error("No value");
      return {
        size: Number.parseFloat(getComputedStyle(value).fontSize),
        height: value.getBoundingClientRect().height,
        cut: value.scrollWidth > value.clientWidth,
        says: value.innerText,
      };
    }, width);
  const [wide, narrow, narrower] = [
    await at(600),
    await at(270),
    await at(240),
  ];
  for (const shown of [wide, narrow, narrower]) {
    expect(shown.cut).toBe(false);
    expect(shown.says).toContain("12,345,678");
    // The row's offsets hold at every size.
    expect(shown.height).toBe(wide.height);
  }
  expect(narrow.size).toBeLessThan(wide.size);
  expect(narrower.size).toBeLessThan(narrow.size);
}, 30_000);

it("keeps a change inside its tile at every width, broken only between its parts", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  await page.goto(`${vite.origin}${path}#long`);
  const tile = page.locator("[data-kpi-tile][data-hero]");
  await tile.locator("[data-kpi-until]").first().waitFor();
  const at = (width: number) =>
    tile.evaluate((element, px) => {
      if (!(element instanceof HTMLElement)) throw new Error("No tile");
      element.style.flex = "none";
      element.style.width = `${String(px)}px`;
      const change = element.querySelector("[data-kpi-change]");
      if (change === null) throw new Error("No change");
      const style = getComputedStyle(element);
      // The verdict is for a screen reader only.
      const parts = [
        ...change.querySelectorAll(":scope > :not([data-kpi-verdict])"),
      ];
      return {
        past:
          change.getBoundingClientRect().right -
          (element.getBoundingClientRect().right -
            Number.parseFloat(style.paddingRight) -
            Number.parseFloat(style.borderRightWidth)),
        lines: new Set(
          parts.map((part) => Math.round(part.getBoundingClientRect().top)),
        ).size,
        // The parts broken over two lines, by what they say.
        broken: parts
          .filter(
            (part) =>
              new Set(
                [...part.getClientRects()].map((box) => Math.round(box.top)),
              ).size !== 1,
          )
          .map(
            (part) =>
              `${part.textContent} ${JSON.stringify([...part.getClientRects()])}`,
          ),
      };
    }, width);
  expect(await at(600)).toMatchObject({ lines: 1, broken: [] });
  // Wider than the 12rem where a tile's value steps down.
  for (const width of [240, 226, 210]) {
    const shown = await at(width);
    expect(shown.past).toBeLessThanOrEqual(0.5);
    expect(shown.broken).toEqual([]);
  }
  expect((await at(226)).lines).toBeGreaterThan(1);
}, 30_000);

it.each([1280, 375])(
  "opens a page from a tile's number and keeps the tile's size in a window %i px wide",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 2000 } });
    await page.goto(`${vite.origin}${path}`);
    const tiles = page.locator("[data-kpi-tile]");
    await tiles.locator(SPARK).nth(3).waitFor();
    // The number's link says where it goes and still reads the number out.
    const number = tiles
      .nth(1)
      .getByRole("link", { name: /^Open Orders list: Orders .*3,135/u });
    expect(await number.getAttribute("href")).toBe(
      "/pages/sales/orders?period=month_to_date&compare=prior_period",
    );
    const name = tiles.nth(1).locator("[data-kpi-link]");
    expect(await name.getAttribute("href")).toBe(
      "/catalog/metrics/shop/orders",
    );
    // The first tile is one link to its definition: both are laid out alike.
    const [plain, linked] = await tiles.evaluateAll((all) =>
      all.slice(0, 2).map((tile) => {
        const top = tile.getBoundingClientRect().top;
        const value = tile.querySelector("[data-kpi-value]");
        return {
          height: tile.getBoundingClientRect().height,
          value: (value?.getBoundingClientRect().top ?? 0) - top,
        };
      }),
    );
    expect(linked).toEqual(plain);
    // A narrow window, as a phone, has the mark; a wide one says it on hover.
    expect(await tiles.nth(1).locator(".kpi-opens-mark:visible").count()).toBe(
      width < 640 ? 1 : 0,
    );
    const look = (tile: number) =>
      tiles.nth(tile).evaluate((all) => {
        const value = all.querySelector("[data-kpi-value]");
        const hint = all.querySelector<HTMLElement>("[data-kpi-hint]");
        return {
          line: value && getComputedStyle(value).textDecorationLine,
          says: hint?.checkVisibility() === true ? hint.innerText : "",
        };
      });
    const quiet = { line: "none", says: "" };
    expect(await look(1)).toEqual(quiet);
    await tiles.nth(1).locator("[data-kpi-value]").hover();
    expect(await look(1)).toEqual({
      line: "underline",
      says: "Open Orders list",
    });
    // The change keeps its own sentence, and a tile without a link its look.
    await tiles.nth(1).locator("[data-kpi-change]").hover();
    expect((await look(1)).says).toMatch(/^Up 171 on 2,964/u);
    await tiles.nth(0).locator("[data-kpi-value]").hover();
    expect(await look(0)).toEqual(quiet);
    await page.mouse.move(1, 1);
    await name.focus();
    await page.keyboard.press("Tab");
    const focused = await look(1);
    expect(focused.line).toBe("underline");
    expect(focused.says).toMatch(/^Open Orders list\s+Up 171/u);
    // A finger has room on the number.
    expect((await number.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  },
  30_000,
);

it.each([1280, 375])(
  "opens a page from the number of a tile that shows its parts in a window %i px wide",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 2000 } });
    await page.goto(`${vite.origin}${path}`);
    const tiles = page.locator("[data-kpi-tile]");
    await tiles.locator(SPARK).nth(3).waitFor();
    const tile = tiles.nth(2);
    const parts = tile.locator(".kpi-parts li");
    const number = tile.getByRole("link", { name: /^Open Returns list: /u });
    const folded = await number.getAttribute("href");
    expect(await parts.first().isVisible()).toBe(false);

    await page.locator("[data-breakdown-toggle]").click();
    await parts.first().waitFor();
    expect(await parts.count()).toBe(2);
    // The parts add no other group to the number, so it opens the same page.
    expect(await number.getAttribute("href")).toBe(folded);
    // Nor does the box that names the page stand over them.
    await tile.locator("[data-kpi-value]").hover();
    const hint = await tile.locator("[data-kpi-hint]").boundingBox();
    const first = await parts.first().boundingBox();
    if (hint === null || first === null) throw new Error("Not drawn");
    expect(hint.y + hint.height).toBeLessThanOrEqual(first.y);

    // A press on a part goes nowhere; one on the number leaves the page.
    await parts.first().click();
    expect(await tiles.count()).toBe(5);
    await tile.locator("[data-kpi-value]").click();
    await expect.poll(() => tiles.count()).toBe(0);
  },
  30_000,
);
