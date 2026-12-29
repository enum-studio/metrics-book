// @vitest-environment node
import { resolve } from "node:path";
import { chromium, expect as check, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";

// The assistant of the public demo in a real browser, over the real api open
// without a sign-in: its prepared questions, their charts and nothing else of
// Ask AI.

const REFUSED =
  "Failed to load resource: the server responded with a status of";

let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  stack = await startStack(resolve("dist"), undefined, true);
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await stack?.close();
  }
});

it.each([1280, 375])(
  "shows a visitor each prepared answer, and asks no model, at %i",
  async (width) => {
    if (!browser || !stack) throw new Error("The stack did not start");
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      viewport: { width, height: 900 },
    });
    try {
      const page = await context.newPage();
      const wrong: string[] = [];
      const asked = new Set<string>();
      page.on("pageerror", (error) => wrong.push(error.message));
      page.on("console", (message) => {
        // The browser words a refused request without its address, so those
        // are read from the responses below.
        if (message.type() === "error" && !message.text().startsWith(REFUSED))
          wrong.push(message.text());
      });
      page.on("response", (response) => {
        const { pathname } = new URL(response.url());
        // Every page asks for the answers' version, which a visitor may not read.
        const said = `${response.request().method()} ${pathname} ${String(response.status())}`;
        if (response.status() >= 400 && said !== "GET /api/v1/cache 401")
          wrong.push(said);
      });
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.includes("/ask-in-search/"))
          asked.add(`${request.method()} ${pathname}`);
      });
      await page.goto("/search");
      const panel = page.getByRole("region", { name: "Ask Mira" });
      await check(panel).toContainText("No AI is asked");
      const questions = panel.locator("button[aria-pressed]");
      await check(questions).toHaveCount(5);
      // Before one is pressed: an answer's chart can bring pressed buttons too.
      for (const question of await questions.all()) {
        const box = await question.boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(32);
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
          width - 16,
        );
      }
      for (const [at, title] of [
        "Products",
        "Management overview",
        "Operations and returns",
        "Customer retention",
      ].entries()) {
        await questions.nth(at).click();
        await check(panel).toContainText(`Already on a page · ${title}`);
        await check(
          panel.locator("table, [role=table], .data-card, svg").last(),
        ).toBeVisible();
      }
      // What an answer's own controls change shows in the answer, and the
      // reader stays on the search page with it.
      const stays = async () => {
        await check(page.getByText("Something went wrong")).toHaveCount(0);
        expect(new URL(page.url()).pathname).toBe("/search");
      };
      const asTable = panel.getByRole("button", { name: "Table", exact: true });
      await asTable.click();
      await check(asTable).toHaveAttribute("aria-pressed", "true");
      await check(
        panel.locator("table, [role=table], .data-card").first(),
      ).toBeVisible();
      await stays();
      await questions.nth(0).click();
      await check(panel).toContainText("Already on a page · Products");
      if (width < 640) {
        const order = panel.getByRole("button", {
          name: /^(Ascending|Descending)$/,
        });
        const before = (await order.textContent()) ?? "";
        await order.click();
        await check(order).not.toHaveText(before);
      } else {
        const sorted = panel.locator("th[aria-sort=descending]");
        await check(sorted).toContainText("Net sales");
        await sorted
          .locator("button.data-sort, button.data-sort-plain")
          .click();
        await check(panel.locator("th[aria-sort=ascending]")).toContainText(
          "Net sales",
        );
      }
      await stays();
      // Only a person has a space to add it to.
      await check(
        panel.getByRole("button", { name: "Add to Your space" }),
      ).toHaveCount(0);
      await questions.nth(4).click();
      await check(panel).toContainText("There is no forecast.");
      expect([...asked]).toEqual(["GET /api/v1/ask-in-search/prepared"]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
      expect(wrong).toEqual([]);
    } finally {
      await context.close();
    }
  },
  120_000,
);
