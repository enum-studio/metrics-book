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

// The sample's days and its plan are those of 2026, whatever year it is now.
const GOALS = "/goals?period=2026-Q4";

it("fits the goals table in its card from 1024 up, the level goal's row included", async () => {
  if (!stack || !browser) throw new Error("Goals stack did not start");
  // 2560 is a wide monitor: the line under the chips and the columns after
  // Landing must not run past the card or the page there either.
  for (const width of [1024, 1280, 1920, 2560]) {
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height: 900 },
    });
    try {
      const page = await context.newPage();
      // The signed-in person's own plan, Marketing, opens first.
      await page.goto(GOALS);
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

it("sorts an opened split by a heading, keeps the choice in the address and returns to the plan's order", async () => {
  if (!stack || !browser) throw new Error("Goals stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width: 1280, height: 900 },
  });
  try {
    const page = await context.newPage();
    await page.goto(GOALS);
    await page
      .locator(".goal-row")
      .or(page.getByRole("alert"))
      .first()
      .waitFor();
    await page
      .getByRole("button", { name: /^Show .* breakdown$/u })
      .first()
      .click();
    const rows = page.locator(".goal-split-row .goal-so strong");
    await rows.nth(1).waitFor();
    const soFar = async () =>
      (await rows.allTextContents())
        .map((text) => Number.parseFloat(text.replace(/[^0-9.-]/gu, "")))
        .filter((value) => !Number.isNaN(value));
    const planOrder = await soFar();
    const sorted = (values: number[], sign: number) =>
      values.every(
        (value, index) =>
          index === 0 || sign * (value - (values[index - 1] ?? value)) >= 0,
      );
    const heading = page
      .locator("[role='columnheader']")
      .filter({ hasText: "So far" })
      .first();
    await heading.getByRole("button").click();
    await page.waitForURL(/sort=so_far/u);
    expect(page.url()).not.toContain("direction=");
    await browserExpect(heading).toHaveAttribute("aria-sort", "ascending");
    expect(sorted(await soFar(), 1)).toBe(true);
    await heading.getByRole("button").click();
    await page.waitForURL(/direction=desc/u);
    await browserExpect(heading).toHaveAttribute("aria-sort", "descending");
    expect(sorted(await soFar(), -1)).toBe(true);
    // A reload on the link keeps the sort, and the opened split is sorted too.
    await page.reload();
    await page
      .getByRole("button", { name: /^Show .* breakdown$/u })
      .first()
      .click();
    await rows.nth(1).waitFor();
    expect(sorted(await soFar(), -1)).toBe(true);
    await browserExpect(
      page
        .locator("[role='columnheader']")
        .filter({ hasText: "So far" })
        .first(),
    ).toHaveAttribute("aria-sort", "descending");
    await page
      .locator("[role='columnheader']")
      .filter({ hasText: "So far" })
      .first()
      .getByRole("button")
      .click();
    await page.waitForURL((url) => !url.search.includes("sort="));
    expect(await soFar()).toEqual(planOrder);
  } finally {
    await context.close();
  }
}, 300_000);
