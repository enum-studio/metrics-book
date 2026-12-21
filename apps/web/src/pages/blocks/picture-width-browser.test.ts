// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// A dashboard's tile row has no box of its own (`display: contents`), so only a
// real browser says what width its picture is asked for. It must be the row's.
const path = "/picture-width-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head>${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/tiles-hover.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "picture-width-test",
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
  "asks for a tile's picture as wide as its row in a window %i px wide",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 2000 } });
    const asked: unknown[] = [];
    await page.route("**/api/v1/pages/*/export", async (route) => {
      asked.push(route.request().postDataJSON());
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({
          error: "pages.export_block_left_out",
          message: "No.",
        }),
      });
    });
    await page.goto(`${vite.origin}${path}`);
    const row = page.locator(".dashboard-metrics").first();
    await row.locator("[data-kpi-tile] svg").first().waitFor();
    // The tile's own wrapper draws no box.
    expect(
      await row
        .locator("> [data-block]")
        .evaluate((block) => getComputedStyle(block).display),
    ).toBe("contents");
    const real = Math.round((await row.boundingBox())?.width ?? 0);
    expect(real).toBeGreaterThan(160);
    await row.locator("[data-download]").first().click();
    await page.locator("[data-image]").click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toMatchObject({
      format: "png",
      block: "0.0",
      width: real,
    });
  },
  30_000,
);
