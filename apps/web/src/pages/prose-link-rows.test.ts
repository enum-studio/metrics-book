// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

const path = "/prose-link-rows-test";
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<body><main>
  <div data-block="prose"><ul>
    <li data-link-only id="alone"><a href="#a" style="font-size:14px">Returns</a></li>
    <li id="sentence">Net sales excludes VAT; see <a href="#b" style="font-size:14px">returns</a> for refunds.</li>
  </ul></div>
<script type="module">import "/src/styles.css"; import "/src/pages/dashboard.css";</script></main></body></html>`;

it("gives a list item that is only a link a 44 px row, and leaves a link in a sentence inline", async () => {
  const vite = await startTestVite({
    name: "prose-link-rows-test",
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
    await page.waitForFunction(
      () => document.querySelector("#alone a")?.getBoundingClientRect().height,
    );
    const height = async (id: string) =>
      (await page.locator(`#${id} a`).boundingBox())?.height ?? 0;
    expect(await height("alone")).toBeGreaterThanOrEqual(44);
    expect(await height("sentence")).toBeLessThan(30);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30000);
