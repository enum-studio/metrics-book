// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

let browser: Browser | undefined;
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
beforeAll(async () => {
  const path = "/row-height-test";
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head><body><div id="root"></div><script type="module" src="/src/pages/row-height.fixture.ts"></script></body></html>`;
  vite = await startTestVite({
    name: "row-height-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml(path, html)
          .then((page) => response.end(page), next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

const heights = (width: number) =>
  async function measure() {
    if (!browser || !vite) throw new Error("Browser setup incomplete");
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    try {
      await page.goto(vite.origin + "/row-height-test");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      return await page.evaluate(() => {
        const box = (selector: string) =>
          document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
        return {
          short: box('[data-block="table"] [data-card]'),
          tall: box('[data-block="waterfall"] [data-card]'),
          frame: box("iframe"),
          other: box('[data-block="pivot"] [data-card]'),
        };
      });
    } finally {
      await page.close();
    }
  };

it("draws side by side cards at one height from 1024 px", async () => {
  const { short, tall, frame, other } = await heights(1920)();
  expect(tall).toBeGreaterThan(200);
  expect(Math.abs(short - tall)).toBeLessThan(1);
  // The drawing's own height is its least; it grows to the card's.
  expect(frame).toBeGreaterThan(160);
  expect(Math.abs(frame - other)).toBeLessThan(1);
});

it("leaves stacked blocks at their own heights on a phone", async () => {
  const { short, tall, frame } = await heights(375)();
  expect(short).toBeLessThan(tall - 100);
  expect(frame).toBe(160);
});
