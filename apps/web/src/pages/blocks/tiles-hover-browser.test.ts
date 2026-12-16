// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { coreLook, corePalettes } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// Tiles follow the week pointed at on a chart below them. Only a real browser
// lays them out, so only this says that the chart stays under the pointer.
const path = "/tiles-hover-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const palette = corePalettes()["harbor"];
  if (palette === undefined) throw new Error("No harbor palette");
  const html = `<!doctype html><html lang="en"><head><style>${palette}\n${coreLook()}</style></head>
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
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

it.each([1280, 375])(
  "keeps the chart in place in a window %i px wide while the tiles show the week pointed at",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({
      viewport: { width, height: 2000 },
    });
    await page.goto(`${vite.origin}${path}`);
    const tiles = page.locator("[data-kpi-tile]");
    await tiles.locator("svg").nth(3).waitFor();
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

    // Just inside the top of the plot, where a chart that moved down a line
    // would leave the pointer.
    const x = rest.chart.x + rest.chart.width / 2;
    const y = rest.chart.y + 60;
    // Over most of the thirteen weeks.
    for (let step = -4; step <= 4; step += 1) {
      await page.mouse.move(x + (step * rest.chart.width) / 14, y);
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
