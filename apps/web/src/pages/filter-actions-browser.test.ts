// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

const path = "/filter-actions-test";
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<body><main>
  <div class="page-controls">
    <div class="filter-actions flex items-center gap-2" id="icons"></div>
    <div class="filter-actions flex items-center gap-2" id="words" data-labels="words"></div>
  </div>
<script type="module">import "/src/styles.css"; import "/src/pages/dashboard.css"; import "/src/pages/page-head.css";</script></main></body></html>`;

it("sticks a phone's icon buttons over the filters, and lets words scroll with them", async () => {
  const vite = await startTestVite({
    name: "filter-actions-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(path, html).then((html) => {
          response.end(html);
        }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({
      viewport: { width: 375, height: 680 },
    });
    await page.goto(`${vite.origin}${path}`, { waitUntil: "networkidle" });
    const position = (id: string) =>
      page
        .locator(`#${id}`)
        .evaluate((element) => getComputedStyle(element).position);
    await expect.poll(() => position("icons")).toBe("sticky");
    expect(await position("words")).toBe("static");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30000);
