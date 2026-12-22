// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// The app's own page and router with one chart that stops, and with a chart
// whose file is gone: only a browser loads code late and fails to.
const PAGES: Record<string, string | undefined> = {
  "/block-boundary-test": "/src/pages/row-height-page.fixture.tsx",
  "/block-boundary-export": "/src/pages/blocks/block-boundary.fixture.tsx",
};
const LINE = "/src/charts/line.tsx";
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = (
    script: string,
  ) => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="${script}"></script></body></html>`;
  vite = await startTestVite({
    name: "block-boundary-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0] ?? "";
        const script = PAGES[path];
        if (script === undefined) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(path, html(script)).then((page) => {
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

async function open(width: number, line: "stops" | "gone") {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width, height: 850 } });
  const uncaught: string[] = [];
  page.on("pageerror", (error) => uncaught.push(error.message));
  await page.route(
    (url) => url.pathname === LINE && !url.searchParams.has("real"),
    (route) =>
      line === "gone"
        ? route.fulfill({ status: 404, body: "Not found" })
        : route.fulfill({
            contentType: "text/javascript",
            // A trend's line stops; a tile's small one draws.
            body: `import * as real from "${LINE}?real";
export const LineView = (props) => {
  if (!props.sparkline && !window.mended) throw new Error("The chart stopped");
  return real.LineView(props);
};`,
          }),
  );
  await page.goto(`${vite.origin}/block-boundary-test`);
  await page.locator("[data-block-unavailable]").first().waitFor();
  return { page, uncaught };
}
const trends = (page: Page) => page.locator('[data-block="trend"]');

it.each([1280, 375])(
  "keeps the page when its charts stop, and draws them on Try again, at %i",
  async (width) => {
    const { page, uncaught } = await open(width, "stops");
    const failed = trends(page).locator("[data-block-unavailable]");
    const count = await trends(page).count();
    await expect.poll(() => failed.count()).toBe(count);
    // The title, the filters and every other block are still there.
    expect(await page.locator("h1").first().textContent()).toContain(
      "Sales overview",
    );
    expect(
      await page.getByRole("button", { name: /period|month/iu }).count(),
    ).toBeGreaterThan(0);
    await page.locator('[data-block="kpi_tiles"] .mb-kpi').first().waitFor();
    expect(
      await page
        .locator('[data-block]:not([data-block="trend"])')
        .locator("[data-block-unavailable]")
        .count(),
    ).toBe(0);
    expect(await page.locator("[data-page-failure]").count()).toBe(1);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    ).toBe(0);
    await page.evaluate(() => Reflect.set(window, "mended", true));
    await trends(page)
      .first()
      .getByRole("button", { name: "Try again" })
      .click();
    await trends(page)
      .first()
      .locator('svg[baseProfile="full"]')
      .first()
      .waitFor();
    expect(await failed.count()).toBe(count - 1);
    expect(uncaught).toEqual([]);
    await page.close();
  },
  60_000,
);

it("keeps the page when a chart's file is gone, and offers a reload", async () => {
  const { page } = await open(1280, "gone");
  await trends(page)
    .first()
    .getByRole("button", { name: "Reload the page" })
    .waitFor();
  expect(await page.locator("h1").first().textContent()).toContain(
    "Sales overview",
  );
  expect(
    await page
      .locator('[data-block="notice"] [data-block-unavailable]')
      .count(),
  ).toBe(0);
  // Once the new version answers, the reload draws the chart.
  await page.unrouteAll();
  await trends(page)
    .first()
    .getByRole("button", { name: "Reload the page" })
    .click();
  await trends(page)
    .first()
    .locator('svg[baseProfile="full"]')
    .first()
    .waitFor();
  expect(await page.locator("[data-block-unavailable]").count()).toBe(0);
  await page.close();
}, 60_000);

it("fails an export at once, with the error as the page's own", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage();
  // report_previews.py fails with preview_script_failed on this event.
  const uncaught: string[] = [];
  page.on("pageerror", (error) => uncaught.push(error.message));
  await page.goto(`${vite.origin}/block-boundary-export`);
  await page.locator('body[data-page-settled="failed"]').waitFor();
  expect(uncaught).toEqual(["The chart stopped"]);
  await page.close();
}, 60_000);
