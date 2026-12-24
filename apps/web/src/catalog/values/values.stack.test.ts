// @vitest-environment node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  chromium,
  expect as check,
  type Browser,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { navigation, startStack } from "../../../scripts/check-ui-stack";

let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  stack = await startStack(resolve("dist"), (project) => {
    const path = resolve(project, "brand/brand.json");
    const brand: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof brand !== "object" || brand === null)
      throw new Error("Missing fixture brand");
    writeFileSync(
      path,
      JSON.stringify({ ...brand, locale: "da-DK", currency: "DKK" }),
    );
  });
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});
// Every case starts with the full query allowance. Without this, whether a
// case meets the real query limit depends on how fast the earlier cases ran.
beforeEach(async () => {
  await stack?.freshAllowance();
});

/**
 * Opens a Values page and waits for its first successful values answer. The
 * chart, the table and the headline render from it; a busy machine slows that
 * answer, and the page retries a 429 from the real query limit, so the test
 * waits for the answer instead of a clock. Its own timeout bounds the wait.
 */
async function openValues(page: Page, path: string) {
  const answered = page.waitForResponse(
    (response) => {
      const { pathname } = new URL(response.url());
      return (
        response.ok() &&
        pathname.startsWith("/api/v1/metrics/") &&
        pathname.endsWith("/values")
      );
    },
    { timeout: 0 },
  );
  await page.goto(path);
  await answered;
}
it("shares the About header and retains the Values search", async () => {
  if (!stack || !browser) throw new Error("Values stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    await openValues(
      page,
      "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=90d&grain=day&breakdown=channel&lines=true",
    );
    await check(page.getByRole("heading", { level: 1 })).toHaveText(
      "Total net sales excl VAT",
    );
    await check(
      page.getByRole("link", { name: "Sales", exact: true }),
    ).toHaveAttribute("href", "/catalog/datasets/ecommerce_sales");
    await check(
      page.getByText("From template", { exact: false }),
    ).toBeVisible();
    const values = page.getByRole("link", { name: "Values", exact: true });
    await check(values).toHaveAttribute("aria-current", "page");
    const href = await values.getAttribute("href");
    if (href === null) throw new Error("Values tab has no link");
    const search = new URL(href, stack.baseURL).searchParams;
    expect(search.get("period")).toBe("90d");
    expect(search.get("grain")).toBe("day");
    expect(search.get("breakdown")).toBe("channel");
    expect(search.get("lines")).toBe("true");
  } finally {
    await context.close();
  }
}, 120_000);
it("opens validated controls, filters without losing members, shares line mode and downloads fresh CSV", async () => {
  if (!stack || !browser) throw new Error("Values stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const page = await context.newPage();
    await openValues(
      page,
      "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=evil&grain=evil&breakdown=evil",
    );
    await check(page.locator("[data-values-chart] svg")).toBeVisible();
    await check(page.locator("h1")).toHaveText("Total net sales excl VAT");
    await check(
      page.getByRole("link", { name: "Values", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await page
      .getByLabel("Break down by", { exact: true })
      .selectOption("channel");
    const rows = page.locator("tbody tr");
    await check(rows).not.toHaveCount(0);
    const members = await rows.count();
    const allValue = await rows.last().locator("td").first().textContent();
    const member = rows.first().locator(".values-member");
    const memberName = await member.textContent();
    const memberValue = await rows.first().locator("td").first().textContent();
    if (memberName === null || memberValue === null || allValue === null)
      throw new Error("Missing breakdown fixture values");
    await rows.first().locator("td").first().click();
    await check(page.locator("[data-headline-value]")).toHaveText(memberValue);
    await check(rows).toHaveCount(members);
    await check(rows.last().locator("td").first()).toHaveText(allValue);
    await page.getByRole("button", { name: `Clear ${memberName}` }).click();
    await page.getByLabel("One line per channel").check();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("lines"))
      .toBe("true");
    await page.reload();
    await check(page.getByLabel("One line per channel")).toBeChecked();
    await page.getByLabel("Date range", { exact: true }).selectOption("12m");
    await check(page.locator("details code")).toContainText("month()");
    await page.getByLabel("Group by", { exact: true }).selectOption("day");
    await page.getByLabel("Date range", { exact: true }).selectOption("7d");
    await check(page.locator("details code")).toContainText("day()");
    await page.setViewportSize({ width: 375, height: 900 });
    // A phone gets a card per member, with every column the table had.
    const total = page.getByRole("row").filter({
      has: page.getByRole("button", { name: "Total", exact: true }),
    });
    // Each label is drawn before its value, as `"Value"` or `"Value" / ""`.
    expect(
      await total.evaluate((row) => [
        getComputedStyle(row).display,
        ...[...row.querySelectorAll("[data-label]")].map(
          (cell) => getComputedStyle(cell, "::before").content.split(" / ")[0],
        ),
      ]),
    ).toEqual(["grid", '"Value"', '"Share"', '"Last year"', '"Change"']);
    // The chart redraws at the new width from a ResizeObserver, which a busy
    // machine runs later; until then its svg keeps the desktop width.
    await page.waitForFunction(
      () => {
        const chart = document.querySelector("[data-values-chart]");
        const svg = chart?.querySelector("svg");
        return (
          chart instanceof HTMLElement &&
          svg instanceof SVGElement &&
          svg.getBoundingClientRect().width <= chart.clientWidth
        );
      },
      undefined,
      { timeout: 0 },
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    await page.getByText("Show the query", { exact: true }).click();
    await page.getByRole("button", { name: "Copy query", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      await page.locator("details code").textContent(),
    );
    let freshReads = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/values") && !url.searchParams.has("format"))
        freshReads++;
    });
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download CSV" }).click();
    expect((await download).suggestedFilename()).toBeTruthy();
    expect(freshReads).toBe(0);
    expect(new URL(page.url()).searchParams.has("token")).toBe(false);
    await openValues(
      page,
      "/catalog/metrics/ecommerce_sales/average_order_value_excl_vat/values?breakdown=channel",
    );
    await check(page.locator("[data-values-chart] svg")).toBeVisible();
    await check(
      page.getByRole("columnheader", { name: "Share", exact: true }),
    ).toHaveCount(0);
    await check(
      page.getByRole("button", { name: "Total", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
}, 120_000);

it("hovers SVG tooltips under the real CSP at both sizes and themes", async () => {
  if (!stack || !browser) throw new Error("Values stack did not start");
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1280, 375]) {
      const context = await browser.newContext({
        baseURL: stack.baseURL,
        storageState: stack.storageState,
        colorScheme,
        viewport: { width, height: 900 },
      });
      try {
        await context.addInitScript(() => {
          window.addEventListener("securitypolicyviolation", (event) => {
            document.documentElement.setAttribute(
              "data-csp-violation",
              event.violatedDirective,
            );
          });
        });
        const page = await context.newPage();
        const failures: string[] = [];
        page.on("pageerror", () => failures.push("pageerror"));
        page.on("console", (message) => {
          if (message.type() === "error") failures.push("console error");
        });
        for (const lines of [false, true]) {
          await openValues(
            page,
            `/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=90d&breakdown=${lines ? "channel" : "none"}&lines=true`,
          );
          const chart = page.locator("[data-values-chart]");
          await check(chart.locator("svg")).toBeVisible();
          await check(
            page.getByText("Through 24 Oct 2026", { exact: true }),
          ).toBeVisible();
          // The chart's place is final once the navigation beside it is in.
          await navigation(page);
          const bounds = await chart.boundingBox();
          if (!bounds) throw new Error("Missing chart bounds");
          await page.mouse.move(
            bounds.x + bounds.width * 0.42,
            bounds.y + bounds.height * 0.45,
          );
          if (!lines)
            await check(chart.locator("svg")).toContainText("Change:");
          await check(page.locator("html")).not.toHaveAttribute(
            "data-csp-violation",
          );
          expect(failures).toEqual([]);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
        }
      } finally {
        await context.close();
      }
    }
}, 180_000);

it.each([
  "repeat_purchase_rate_within_365_days",
  "average_365_day_net_sales_per_new_customer_excl_vat",
])(
  "shows %s through its mature end with a complete last-year window",
  async (metric) => {
    if (!stack || !browser) throw new Error("Values stack did not start");
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
    });
    try {
      const page = await context.newPage();
      await openValues(
        page,
        `/catalog/metrics/ecommerce_customers/${metric}/values?period=90d&breakdown=none`,
      );
      await check(page.locator("[data-values-chart] svg")).toBeVisible();
      await check(
        page.getByText("Through 24 Oct 2025", { exact: true }),
      ).toBeVisible();
      const headline = page.locator("[data-headline-value]").locator("..");
      await check(headline).toContainText(
        metric === "repeat_purchase_rate_within_365_days"
          ? "30,8\u00a0%"
          : "297,06",
      );
      await check(headline).not.toContainText("No comparison value");
      await check(page.locator("[data-headline-value]")).not.toHaveText(
        "No value",
      );
      await check(page.locator("details code")).toContainText("@2025-07-27");
      await check(page.locator("details code")).toContainText("@2025-10-24");
    } finally {
      await context.close();
    }
  },
  60_000,
);

it("wires the delivered brand into catalog values, breakdown and chart", async () => {
  if (!stack || !browser) throw new Error("Values stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    await openValues(
      page,
      "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=28d&breakdown=channel",
    );
    await check(page.locator("[data-headline-value]")).toHaveText(
      /^[\d.]+,\d{2}\u00a0€$/u,
    );
    await check(
      page.locator("tbody tr").first().locator("td").first(),
    ).toHaveText(/^[\d.]+,\d{2}\u00a0€$/u);
    await check(page.locator("[data-values-chart] svg")).toContainText(
      /\d\.\d{3}.*€/u,
    );
  } finally {
    await context.close();
  }
}, 120_000);

it("keeps the last chart, table and AQL when the real query limit refuses a new range", async () => {
  if (!stack || !browser) throw new Error("Values stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    await openValues(
      page,
      "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=28d&breakdown=channel",
    );
    const chart = page.locator("[data-values-chart] svg");
    await check(chart).toBeVisible();
    const value = await page.locator("[data-headline-value]").textContent();
    const rows = await page.locator("tbody").textContent();
    const aql = await page.locator("details code").textContent();
    let status = 200;
    for (let attempt = 0; attempt < 100 && status !== 429; attempt++) {
      const response = await page.request.get(
        "/api/v1/metrics/ecommerce_sales.total_net_sales_excl_vat/values?period=28d&breakdown=none",
      );
      status = response.status();
      expect([200, 429]).toContain(status);
    }
    expect(status).toBe(429);
    const refused = page.waitForResponse(
      (response) => response.status() === 429,
    );
    await page.getByLabel("Date range", { exact: true }).selectOption("7d");
    const response = await refused;
    const wait = response.headers()["retry-after"];
    expect(wait).toMatch(/^[1-9][0-9]*$/u);
    await check(page.getByLabel("Date range", { exact: true })).toHaveValue(
      "7d",
    );
    await check(page.getByRole("main").getByRole("status")).toHaveText(
      `Too many requests. You are seeing the last result. Try again in ${String(wait)} s.`,
    );
    await check(chart).toBeVisible();
    await check(page.locator("[data-headline-value]")).toHaveText(value ?? "");
    await check(page.locator("tbody")).toHaveText(rows ?? "");
    await check(page.locator("details code")).toHaveText(aql ?? "");
    await check(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await context.close();
  }
}, 120_000);
