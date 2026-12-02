// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { datasetAnswer } from "../../../../api/src/services/catalog-shapes";
import { deadlinedPool } from "../../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../../api/test/database";
import { startStack } from "../../../scripts/check-ui-stack";

declare global {
  interface Window {
    mbScrolls: string[];
  }
}
const WEB = process.cwd();
const OUTPUT = resolve(WEB, "../../.metrics_book/state/dataset/png");
const DATASETS = [
  "customers",
  "inventory",
  "marketing",
  "operations",
  "profit",
  "returns",
  "sales",
  "site",
].map((name) => `ecommerce_${name}`);
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  await mkdir(OUTPUT, { recursive: true });
  stack = await startStack(join(WEB, "dist"));
  const pool = deadlinedPool(roleUrl("migrator"));
  try {
    const { rows } = await pool.query<{
      name: string;
      sessions: number;
      clients: number;
    }>(
      "select current_database() as name, (select count(*)::int from session) as sessions, (select count(*)::int from oauth_client where name = 'check:ui') as clients",
    );
    expect(rows[0]?.name).toMatch(/^web_[0-9]+_cli_[0-9]+$/u);
    expect(rows[0]).toMatchObject({ sessions: 1, clients: 1 });
  } finally {
    await pool.end();
  }
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});
async function withPage(
  name: string,
  width: number,
  colorScheme: "light" | "dark",
  run: (page: Page) => Promise<void>,
) {
  if (!stack || !browser)
    throw new Error("Dataset browser stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    viewport: { width, height: 900 },
    colorScheme,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    // Names the call when the window scrolls on its own; once seen at 375 on a loaded host.
    await page.addInitScript(() => {
      const scrolls: string[] = [];
      window.mbScrolls = scrolls;
      // Focus, anchoring and restoration scroll without a call to wrap.
      addEventListener("scroll", () => {
        scrolls.push(
          `scroll event at ${String(performance.now())} ms: scrollY ${String(scrollY)}, focus ${document.activeElement?.outerHTML.slice(0, 120) ?? "none"}`,
        );
      });
      const record = (name: string) => {
        scrolls.push(`${name}: ${new Error().stack ?? ""}`);
      };
      for (const name of ["scrollTo", "scroll", "scrollBy"] as const) {
        const original = window[name].bind(window);
        window[name] = ((...args: Parameters<typeof window.scrollTo>) => {
          record(name);
          original(...args);
        }) as typeof window.scrollTo;
      }
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with each element below
      const intoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (this: Element, arg) {
        record("scrollIntoView");
        intoView.call(this, arg);
      };
    });
    page.on("pageerror", (error) => {
      console.error(error.message);
    });
    page.on("console", (message) => {
      if (message.type() === "error") console.error(message.text());
    });
    await page.goto(`/catalog/datasets/${name}`);
    // The diagram shows from 768 px; below it each table is a card in a list.
    await browserExpect(
      page
        .locator(width < 768 ? ".table-list .table-card" : ".diagram > svg")
        .first(),
    ).toBeVisible({ timeout: 60_000 });
    const navigation = page.getByRole("button", {
      name: /^(Open|Collapse|Expand) the navigation$/u,
    });
    await browserExpect(navigation).toHaveCount(1);
    await browserExpect(navigation).toBeVisible();
    // Field origins and fonts can finish rendering after the diagram appears.
    await page.waitForFunction(
      () =>
        document.fonts.status === "loaded" &&
        document.querySelector("[data-loading]") === null,
    );
    await browserExpect(page.locator("h1")).toBeVisible();
    if (name === "ecommerce_sales")
      await browserExpect(page.locator("h1")).toHaveText("Sales");
    await run(page);
  } finally {
    await context.close();
  }
}
// The dark theme changes colours and shadows, not the geometry these cases measure.
const cases = [
  ...DATASETS.map((name) => ({ name, theme: "light" as const })),
  { name: "ecommerce_sales", theme: "dark" as const },
];
it.each(cases)(
  "fits $name at 375 in $theme without scrolling its title away",
  async ({ name, theme }) => {
    await withPage(name, 375, theme, async (page) => {
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(375);
      const { scrolled, scrolls } = await page.evaluate(() => ({
        scrolled: window.scrollY,
        scrolls: window.mbScrolls,
      }));
      expect(scrolled, scrolls.join("\n\n")).toBe(0);
      expect(
        (await page.locator("h1").boundingBox())?.y,
      ).toBeGreaterThanOrEqual(0);
      await page.screenshot({
        path: join(OUTPUT, `${name}-375-${theme}.png`),
        fullPage: true,
      });
    });
  },
  120_000,
);
it.each(
  ["ecommerce_sales", "ecommerce_customers"].flatMap((name) =>
    (["light", "dark"] as const).map((theme) => ({ name, theme })),
  ),
)(
  "captures $name at 1280 in $theme",
  async ({ name, theme }) => {
    await withPage(name, 1280, theme, async (page) => {
      const snapshot = await page.locator(".diagram > svg").ariaSnapshot();
      expect(snapshot).toContain('group "Models and joins"');
      expect(snapshot).not.toMatch(/- text: (n|1)\n/);
      await page.screenshot({
        path: join(OUTPUT, `${name}-1280-${theme}.png`),
        fullPage: true,
      });
    });
  },
  120_000,
);
it.each(["ecommerce_sales", "ecommerce_customers"])(
  "captures %s with a table selected at 1280",
  async (name) => {
    await withPage(name, 1280, "light", async (page) => {
      const response = await page.request.get(`/api/v1/datasets/${name}`);
      expect(response.ok()).toBe(true);
      const dataset = datasetAnswer.parse(await response.json());
      const table = dataset.models[0]?.name ?? "";
      await page.goto(
        `/catalog/datasets/${name}?${new URLSearchParams({ table }).toString()}`,
      );
      await browserExpect(page.locator("h2[data-selected]")).toBeVisible({
        timeout: 60_000,
      });
      await page.screenshot({
        path: join(OUTPUT, `${name}-1280-light-selected.png`),
        fullPage: true,
      });
    });
  },
  120_000,
);
it("preserves focus rings, readable types and signed-out shared selections", async () => {
  // The diagram shows from 768 px; below it each table is a card in a list.
  await withPage("ecommerce_sales", 1280, "light", async (page) => {
    for (const selector of [".model-heading", ".model-more"]) {
      const control = page.locator(selector).first();
      await control.focus();
      expect(
        await control.evaluate(
          (element) => getComputedStyle(element).outlineOffset,
        ),
      ).toBe("-3px");
    }
    const selected = await page
      .locator(".model-more")
      .last()
      .evaluate((element) =>
        element.closest("article")?.getAttribute("data-model"),
      );
    if (!selected || !stack || !browser)
      throw new Error("Missing shared selection fixture");
    await page.goto(`/catalog/datasets/ecommerce_sales?table=${selected}`);
    const card = page.locator(`[data-model="${selected}"]`);
    await browserExpect(card.locator(".model-heading")).toHaveAttribute(
      "aria-pressed",
      "true",
      { timeout: 60_000 },
    );
    // Field types show in the selected table's field list.
    expect(
      await page
        .locator(".field-type")
        .first()
        .evaluate((element) => getComputedStyle(element).whiteSpace),
    ).toBe("nowrap");
    await browserExpect
      .poll(
        async () => {
          const bounds = await card.boundingBox();
          const pane = await page.locator(".diagram").boundingBox();
          return (
            bounds !== null &&
            pane !== null &&
            bounds.x >= pane.x &&
            bounds.x + bounds.width <= pane.x + pane.width &&
            bounds.y >= pane.y &&
            bounds.y + bounds.height <= pane.y + pane.height
          );
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const shared = `/catalog/datasets/ecommerce_sales?table=${selected}`;
    const guest = await browser.newContext({ baseURL: stack.baseURL });
    try {
      const response = await guest.request.get(shared, {
        maxRedirects: 0,
        headers: { accept: "text/html" },
      });
      expect(response.status()).toBe(302);
      const redirect = new URL(
        response.headers().location ?? "",
        stack.baseURL,
      );
      expect(redirect.searchParams.get("return")).toBe(shared);
      await page.goto(redirect.searchParams.get("return") ?? "");
      await browserExpect(card.locator(".model-heading")).toHaveAttribute(
        "aria-pressed",
        "true",
        { timeout: 60_000 },
      );
      await browserExpect(page.locator("h2[data-selected]")).toBeVisible();
    } finally {
      await guest.close();
    }
  });
}, 120_000);
