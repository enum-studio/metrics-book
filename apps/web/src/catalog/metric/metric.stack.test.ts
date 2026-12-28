// @vitest-environment node
import { resolve } from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../../scripts/check-ui-stack";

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

it("loads the authorized metric, compact lineage and recorded source, and copies its AQL", async () => {
  if (!stack || !browser) throw new Error("Metric stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const page = await context.newPage();
    await page.goto(
      "/catalog/metrics/ecommerce_sales/average_order_value_excl_vat",
    );
    // The short name is the title, with the full one under it.
    await browserExpect(page.locator("h1")).toHaveText("Average order value");
    await browserExpect(page.locator("[data-metric-header]")).toContainText(
      "Average order value excl VAT",
    );
    await browserExpect(page.locator("[data-fraction]")).toHaveCount(1);
    await page.locator('[data-fold="Built from"] > summary').click();
    await browserExpect(
      page.locator(".lineage-compact .lineage-canvas"),
    ).toBeVisible();
    const inputCards = page.locator(
      '.lineage-card[data-layer="metric"]:not(.lineage-root)',
    );
    await browserExpect(inputCards).toHaveCount(2);
    for (const [name, slug] of [
      ["Number of orders", "number_of_orders"],
      [
        "Total net sales before refunds excl VAT",
        "total_net_sales_before_refunds_excl_vat",
      ],
    ] as const) {
      await browserExpect(
        inputCards.getByRole("link", { name, exact: true }),
      ).toHaveAttribute("href", `/catalog/metrics/ecommerce_sales/${slug}`);
    }
    await browserExpect(
      page.getByRole("button", { name: /\d+\+? more upstream/ }),
    ).toBeVisible();
    await page.locator(".lineage-canvas").scrollIntoViewIfNeeded();
    await browserExpect(
      page.getByRole("button", { name: /\d+\+? more upstream/ }),
    ).toBeInViewport({ ratio: 0.95 });
    for (const card of await inputCards.all())
      await browserExpect(card).toBeInViewport({ ratio: 0.95 });
    await page.getByRole("button", { name: /\d+\+? more upstream/ }).click();
    await browserExpect(
      page.locator('.lineage-card[data-layer="raw"]'),
    ).not.toHaveCount(0);
    await browserExpect(
      page.getByText("Open full lineage", { exact: true }),
    ).toHaveAttribute("href", /up=3.*metrics=true/);
    await page.locator('[data-fold="Used on"] > summary').click();
    await browserExpect(
      page
        .locator('[data-fold="Used on"]')
        .getByRole("link", { name: "Executive flash", exact: true }),
    ).toBeVisible();
    await page.locator('[data-fold="Freshness and tests"] > summary').click();
    await browserExpect(
      page.locator('[data-fold="Freshness and tests"]'),
    ).toContainText("Not published yet");
    await page.locator('[data-fold="Name, owner and code"] > summary').click();
    const detail = (await (
      await page.request.get(
        "/api/v1/metrics/metric:ecommerce_sales.average_order_value_excl_vat",
      )
    ).json()) as { aql: string };
    await page
      .getByRole("button", { name: "Copy AQL expression", exact: true })
      .click();
    await browserExpect(
      page.getByRole("status").filter({ hasText: "Copied" }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      detail.aql,
    );
    const aql = "explore { measures { average_order_value_excl_vat } }";
    const answer = await page.request.post("/api/v1/query", {
      headers: { origin: stack.baseURL },
      data: { dataset: "ecommerce_sales", aql },
    });
    expect(answer.status()).toBe(200);
    await page.setViewportSize({ width: 375, height: 812 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    await page.goto(
      "/catalog/metrics/ecommerce_profit/first_order_contribution_to_acquisition_cost_ratio",
    );
    await page.locator('[data-fold="Name, owner and code"] > summary').click();
    await browserExpect(
      page.locator("[data-numerator] > span").first(),
    ).toBeVisible();
    expect(
      await page
        .locator("[data-numerator] > span")
        .first()
        .evaluate((element) => getComputedStyle(element).textAlign),
    ).toBe("left");
    await page.goto(
      "/catalog/lineage/dataset%3Aecommerce_sales?up=1&down=0&level=models",
    );
    await browserExpect(page.locator(".lineage-root a")).toHaveText("Sales");
  } finally {
    await context.close();
  }
}, 600_000);

it.each([375, 1280])(
  "fits every compact card of the longest metric inside its canvas at %i",
  async (width) => {
    if (!stack || !browser) throw new Error("Metric stack did not start");
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height: 812 },
    });
    try {
      const page = await context.newPage();
      await page.goto(
        "/catalog/metrics/ecommerce_profit/first_order_contribution_to_acquisition_cost_ratio",
      );
      await page.locator('[data-fold="Built from"] > summary').click();
      await browserExpect(
        page.getByRole("button", { name: /\d+\+? more upstream/ }),
      ).toBeVisible();
      const dimensions = page.locator('.lineage-card[data-layer="semantic"]');
      await browserExpect(dimensions).toHaveCount(2);
      for (const name of [
        "Cost of goods sold excl VAT EUR",
        "Expected return losses excl VAT EUR",
      ])
        await browserExpect(
          dimensions.getByRole("link", { name, exact: true }),
        ).toBeVisible();
      await browserExpect
        .poll(() =>
          page.locator(".lineage-root").evaluate((card) => {
            const bounds = card.getBoundingClientRect();
            if (bounds.width < 130) return false;
            return ["a", ".lineage-caption"].every((selector) => {
              const text = card.querySelector(selector);
              if (!text?.textContent) return false;
              const range = document.createRange();
              range.selectNodeContents(text);
              return [...range.getClientRects()].every(
                (rect) =>
                  rect.left >= bounds.left &&
                  rect.right <= bounds.right &&
                  rect.top >= bounds.top &&
                  rect.bottom <= bounds.bottom,
              );
            });
          }),
        )
        .toBe(true);
      await browserExpect
        .poll(() =>
          page.locator(".lineage-pane").evaluate((canvas) => {
            const bounds = canvas.getBoundingClientRect();
            return [...canvas.querySelectorAll(".lineage-card")].filter(
              (card) => {
                const box = card.getBoundingClientRect();
                return (
                  box.left < bounds.left ||
                  box.right > bounds.right ||
                  box.top < bounds.top ||
                  box.bottom > bounds.bottom
                );
              },
            ).length;
          }),
        )
        .toBe(0);
      await page.getByRole("button", { name: /more upstream/ }).click();
      await browserExpect(dimensions).toHaveCount(28);
      await page.locator(".lineage-controls summary").click();
      await browserExpect(
        page.getByLabel("Downstream steps", { exact: true }),
      ).toHaveCount(0);
      await browserExpect(
        page.locator(".lineage-controls summary"),
      ).not.toContainText("down");
    } finally {
      await context.close();
    }
  },
  600_000,
);

it("keeps the metric and formula when the lineage chunk fails", async () => {
  if (!stack || !browser) throw new Error("Metric stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    await page.route("**/assets/embed-*.js", (route) => route.abort());
    await page.goto(
      "/catalog/metrics/ecommerce_sales/average_order_value_excl_vat",
    );
    await browserExpect(page.locator("h1")).toHaveText("Average order value");
    await browserExpect(page.locator("[data-fraction]")).toHaveCount(1);
    await page.locator('[data-fold="Built from"] > summary').click();
    await browserExpect(
      page.locator('[data-fold="Built from"]').getByRole("alert"),
    ).toBeVisible();
  } finally {
    await context.close();
  }
}, 600_000);
