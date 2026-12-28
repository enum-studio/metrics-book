// @vitest-environment node
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  chromium,
  expect as check,
  type Browser,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { startPolicyCerbos } from "../../../api/test/policy-cerbos";
import { startStack } from "../../scripts/check-ui-stack";

// Ask AI in a real browser over the real api: its routes, limits, access
// decisions, page read and production headers. Only the provider is a stand-in
// (apps/api/test/ask-main.ts), which answers the three questions typed here.

const POLICY = `apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: ask_in_search
  version: default
  rules:
    - actions: [use]
      effect: EFFECT_ALLOW
      roles: [admin]
      condition:
        match:
          expr: P.attr.principal_kind == "person"
`;

let policies: string | undefined;
let cerbos: ReturnType<typeof startPolicyCerbos> | undefined;
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  policies = mkdtempSync(join(tmpdir(), "mb-ask-policies-"));
  chmodSync(policies, 0o755);
  cpSync(resolve("../../examples/ecommerce/access/policies"), policies, {
    recursive: true,
  });
  writeFileSync(join(policies, "ask_in_search.yaml"), POLICY);
  cerbos = startPolicyCerbos({ policies });
  stack = await startStack(
    resolve("dist"),
    (project) => {
      appendFileSync(
        join(project, "stack.yml"),
        "\nask_in_search:\n  provider: anthropic\n  model: claude-sonnet-5-6\n  name: Mira\n",
      );
    },
    false,
    false,
    "check_ui",
    true,
    {
      entry: "test/ask-main.ts",
      environment: {
        CERBOS_URL: cerbos.url.href,
        ANTHROPIC_API_KEY: "a-stand-in-and-no-key",
      },
    },
  );
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  try {
    await browser?.close();
    await stack?.close();
  } finally {
    cerbos?.close();
    if (policies) rmSync(policies, { recursive: true, force: true });
  }
});
beforeEach(async () => {
  await stack?.freshAllowance();
});

/** The search page with a question typed, and what the browser complained of. */
async function searching(
  width: number,
  question: string,
  use: (page: Page, asked: string[]) => Promise<void>,
) {
  if (!browser || !stack) throw new Error("The stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width, height: 900 },
  });
  try {
    const page = await context.newPage();
    const wrong: string[] = [];
    const asked: string[] = [];
    page.on("pageerror", (error) => wrong.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") wrong.push(message.text());
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/ask-in-search/ask"))
        asked.push(request.method());
    });
    await page.goto(`/search?q=${encodeURIComponent(question)}`);
    await use(page, asked);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    expect(wrong).toEqual([]);
  } finally {
    await context.close();
  }
}
const panel = (page: Page) => page.getByRole("region", { name: "Ask Mira" });
const ask = (page: Page) =>
  panel(page).getByRole("button", { name: /^Ask Mira/ });

it.each([1280, 375])(
  "asks only when pressed, and draws the chart a page has with a way to it, at %i",
  async (width) => {
    await searching(
      width,
      "which orders were not shipped last year",
      async (page, asked) => {
        await check(ask(page)).toBeVisible();
        await check(panel(page)).toContainText("No figures do.");
        await page.getByRole("searchbox").press("Enter");
        expect(asked).toEqual([]);
        await ask(page).click();
        await check(panel(page)).toContainText("Already on a page · Orders");
        await check(panel(page).locator("[data-read-as]")).toContainText(
          /Number of orders.*last year/,
        );
        await check(
          panel(page).locator("table, [role=table], .data-card").first(),
        ).toBeVisible();
        expect(asked).toEqual(["POST"]);
        await panel(page)
          .getByRole("link", { name: /^Open on / })
          .click();
        await check(page).toHaveURL(/period=last_year.*#block=/);
      },
    );
  },
  120_000,
);

it.each([1280, 375])(
  "draws a new block from governed names, says how it was read and takes a rating, at %i",
  async (width) => {
    await searching(width, "orders by channel last year", async (page) => {
      await ask(page).click();
      await check(panel(page)).toContainText(
        "Made for this question. Nobody has reviewed it.",
      );
      const read = panel(page).locator("[data-read-as]");
      await check(read).toContainText(
        "Number of orders, by Channel, last year",
      );
      await check(panel(page)).toContainText("Organic Search");
      await check(
        panel(page).getByRole("button", { name: "Copy as page block" }),
      ).toBeVisible();
      await panel(page).getByRole("button", { name: "Yes" }).click();
      await check(panel(page)).toContainText("Noted.");
    });
  },
  120_000,
);

it("says why there is no answer and keeps the search results", async () => {
  await searching(
    1280,
    "how many orders will we get in March",
    async (page) => {
      await ask(page).click();
      await check(panel(page)).toContainText("cannot answer");
      await check(
        panel(page).getByRole("link", { name: /Number of orders/ }),
      ).toBeVisible();
      await check(
        page.getByRole("navigation", { name: "Result type" }),
      ).toBeVisible();
    },
  );
}, 120_000);
