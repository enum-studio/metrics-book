// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";
import { sampleLook } from "./test-palettes";

/*
 * Folders as a person sees them: a long name never makes the drawer scroll
 * sideways at 375 px, and the keyboard opens one, in light and dark.
 */
const path = "/nav-folders-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/shell/nav-folders.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "nav-folders-test",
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

describe.each(["", "dark"])("folders in the navigation %s", (mode) => {
  it.each([
    ["the phone's drawer", 375, ""],
    ["the narrow column", 1280, "compact"],
  ])(
    "fit %s, and open with the keyboard",
    async (_, width, form) => {
      if (!browser || !vite) throw new Error("No browser");
      const page = await browser.newPage({
        viewport: { width, height: 700 },
        hasTouch: width === 375,
      });
      try {
        await page.goto(`${vite.origin}${path}?${mode}&${form}`);
        const shut = page.getByRole("button", { name: /^Suppliers/u });
        await shut.waitFor();
        expect(
          await page.evaluate(() => {
            const wide = (each: Element) => each.scrollWidth - each.clientWidth;
            const list = document.querySelector(".thin-scroll");
            return [
              wide(document.documentElement),
              list === null ? -1 : wide(list),
            ];
          }),
        ).toEqual([0, 0]);
        const box = await shut.boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(width === 375 ? 44 : 24);
        // The open folder holds its pages, the shut one draws none.
        const open = page.locator('button[aria-current="true"]');
        expect(await open.getAttribute("aria-expanded")).toBe("true");
        expect(await shut.getAttribute("aria-expanded")).toBe("false");
        await shut.focus();
        await page.keyboard.press("Enter");
        expect(await page.locator("body").getAttribute("data-fold")).toBe(
          "folder:Supply/Suppliers",
        );
      } finally {
        await page.close();
      }
    },
    60_000,
  );
});
