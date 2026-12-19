// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// Customize on the home, laid out by a real browser: jsdom measures nothing,
// so only this says that a row follows the pointer and that the panel fits a
// phone. With MB_SHOTS_DIR set, the home and the open panel are shot.
const path = "/customize-test";
const SHOTS = process.env["MB_SHOTS_DIR"];

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/home/customize.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "customize-test",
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

async function open(width: number) {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: width < 640 ? 812 : 1000 },
  });
  await page.goto(`${vite.origin}${path}`);
  await page.getByRole("button", { name: "Customize" }).waitFor();
  return page;
}
async function shoot(page: Page, name: string) {
  if (SHOTS === undefined) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
const chosen = (page: Page) =>
  page
    .locator("[data-chosen]")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-chosen")));

it.each([1920, 1280, 768, 375])(
  "fits the panel at %i px, and a row follows the pointer",
  async (width) => {
    const page = await open(width);
    try {
      await shoot(page, `home-${String(width)}`);
      await page.getByRole("button", { name: "Customize" }).click();
      await page.locator("[data-chosen]").first().waitFor();
      await shoot(page, `panel-${String(width)}`);
      const before = await chosen(page);
      expect(before).toHaveLength(8);

      // Long names are in the fixture: nothing may pass the panel's edge or
      // scroll sideways, and a name offered to add is read in full.
      const over = await page
        .locator("dialog[data-side-sheet]")
        .evaluate((dialog) => {
          const all = [...dialog.querySelectorAll("*")];
          const right = dialog.getBoundingClientRect().right;
          return {
            past: Math.max(
              0,
              ...all.map((each) => each.getBoundingClientRect().right - right),
            ),
            sideways: Math.max(
              0,
              ...all
                .filter((each) => getComputedStyle(each).overflowY === "auto")
                .map((each) => each.scrollWidth - each.clientWidth),
            ),
            cut: [...dialog.querySelectorAll("[role=option] .command-label")]
              .filter((each) => each.scrollWidth > each.clientWidth)
              .map((each) => each.textContent),
          };
        });
      expect(over).toEqual({ past: 0, sideways: 0, cut: [] });

      const handles = page.locator("[data-handle]");
      const first = await handles.nth(0).boundingBox();
      const third = await handles.nth(2).boundingBox();
      if (!first || !third) throw new Error("No handle");
      const x = first.x + first.width / 2;
      await page.mouse.move(x, first.y + first.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, third.y + third.height / 2, { steps: 12 });
      await page.mouse.up();
      // Let go, the row stays where it was dropped.
      await page.mouse.move(x, first.y + first.height / 2, { steps: 4 });
      expect(await chosen(page)).toEqual([
        before[1],
        before[2],
        before[0],
        ...before.slice(3),
      ]);

      // Dragged back up and let go beside the panel, it keeps the choice.
      if (width >= 1280) {
        await page.mouse.move(x, third.y + third.height / 2);
        await page.mouse.down();
        await page.mouse.move(x, first.y + first.height / 2, { steps: 12 });
        await page.mouse.move(20, first.y + first.height / 2, { steps: 4 });
        await page.mouse.up();
        expect(await chosen(page)).toEqual(before);
      }

      await page.getByRole("combobox").fill("s");
      await shoot(page, `search-${String(width)}`);
      await page.keyboard.press("Escape");
      expect(await page.getByRole("combobox").inputValue()).toBe("");
      await page.keyboard.press("Escape");
      await page
        .locator("dialog[data-side-sheet]")
        .waitFor({ state: "detached" });
      expect(
        await page.evaluate(() => document.activeElement?.textContent),
      ).toBe("Customize");
    } finally {
      await page.close();
    }
  },
  60_000,
);
