// @vitest-environment node
import { resolve } from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";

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

it("fits the goals table in its card from 1024 up, the level goal's row included", async () => {
  if (!stack || !browser) throw new Error("Goals stack did not start");
  for (const width of [1024, 1280, 1920]) {
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height: 900 },
    });
    try {
      const page = await context.newPage();
      // The signed-in person's own plan, Marketing, opens first.
      await page.goto("/goals");
      // The first row waits out the cold read; the named row is then there.
      // A refused read shows its alert instead, and the test names it.
      await page
        .locator(".goal-row")
        .or(page.getByRole("alert"))
        .first()
        .waitFor();
      expect(
        await page.getByRole("alert").allTextContents(),
        `at ${String(width)}`,
      ).toEqual([]);
      // The level goal, whose target cell once carried the plan file's path.
      await browserExpect(
        page.locator(".goal-row", {
          hasText: "Customer acquisition cost excl VAT",
        }),
      ).toBeVisible();
      const overflow = await page.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            ".goal-list, .goal-columns, .goal-row",
          ),
        ]
          .filter((element) => element.scrollWidth > element.clientWidth)
          .map(
            (element) =>
              `${element.className}: ${String(element.scrollWidth)} > ${String(element.clientWidth)}`,
          ),
      );
      expect(overflow, `at ${String(width)}`).toEqual([]);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
        `page scrolls sideways at ${String(width)}`,
      ).toBe(true);
    } finally {
      await context.close();
    }
  }
}, 300_000);
