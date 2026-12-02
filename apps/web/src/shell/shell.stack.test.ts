// @vitest-environment node
import { resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { navigation, startStack } from "../../scripts/check-ui-stack";

let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  stack = await startStack(resolve("dist"));
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});

it.each([1280, 375])(
  "keeps the screen in place at %i px while the navigation waits for the brand",
  async (width) => {
    if (!stack || !browser) throw new Error("Shell stack did not start");
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height: 900 },
    });
    try {
      // Every frame from the screen's first paint until the navigation is in.
      await context.addInitScript(() => {
        const places: string[] = [];
        Reflect.set(window, "mainPlaces", places);
        const frame = () => {
          const main = document.querySelector("main")?.getBoundingClientRect();
          if (main)
            places.push(
              `${String(main.left)},${String(main.top)},${String(main.width)}`,
            );
          if (!document.querySelector("[aria-label='Navigation']"))
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      const page = await context.newPage();
      // A slow brand puts the screen on the page well before the navigation.
      await page.route("**/brand/brand.json", async (route) => {
        await new Promise((done) => setTimeout(done, 1500));
        await route.continue();
      });
      await page.goto("/catalog");
      await navigation(page);
      const places = await page.evaluate(
        () => Reflect.get(window, "mainPlaces") as string[],
      );
      const final = await page.evaluate(() => {
        const main = document.querySelector("main")?.getBoundingClientRect();
        return `${String(main?.left)},${String(main?.top)},${String(main?.width)}`;
      });
      expect(places.length).toBeGreaterThan(1);
      expect(new Set([...places, final])).toEqual(new Set([final]));
    } finally {
      await context.close();
    }
  },
  60_000,
);
