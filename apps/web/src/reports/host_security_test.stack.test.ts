// @vitest-environment node
import { join } from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type BrowserContext,
  type Page,
  type Frame,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";
import { startStack } from "../../scripts/check-ui-stack";

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let frame: Frame;
beforeAll(async () => {
  stack = await startStack(join(process.cwd(), "dist"));
  browser = await chromium.launch();
  const pool = deadlinedPool(roleUrl("migrator"));
  context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    await pool.query("delete from query_rate");
    page = await context.newPage();
    await page.goto("/reports/fixtures/ecommerce/executive/flash.html");
    await browserExpect(
      page
        .frameLocator('iframe[title="Report host"]')
        .frameLocator("iframe")
        .locator("canvas")
        .first(),
    ).toBeVisible({ timeout: 60_000 });
    const reportFrame = page
      .frames()
      .find((frame) => frame.url() === "about:srcdoc");
    if (!reportFrame) throw new Error("No report frame");
    frame = reportFrame;
    await frame.waitForFunction(() => typeof window.Anfra !== "undefined");
  } finally {
    await pool.end();
  }
}, 600_000);
afterAll(async () => {
  await context.close();
  await browser.close();
  await stack.close();
});

it.each([
  ["evil.exe", "evil.exe.csv"],
  ["report.csv.exe", "report.csv.exe.csv"],
  ["page.html", "page.html.csv"],
  ["shell.command", "shell.command.csv"],
  ["../../../evil.csv", "-..-..-evil.csv"],
  ["report\r\n.exe", "report.exe.csv"],
  ["report\u202eexe", "reportexe.csv"],
])(
  "forces a clean CSV name for %j",
  async (filename, expected) => {
    const download = page.waitForEvent("download");
    const result = await frame.evaluate<{ filename: string }>(`(async () => {
      const app = Anfra.createApp({ title: "Download security" });
      const query = app.createQuery("sales", { dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }" });
      return query.export({ filename: ${JSON.stringify(filename)} });
    })()`);
    const file = await download;
    expect(result.filename).toBe(expected);
    expect(file.suggestedFilename()).toBe(expected);
    expect(await file.failure()).toBeNull();
  },
  60_000,
);

// Each pick is one that filters by field cannot say, so the SDK sends it as
// groups of rows. The target groups as the source does, so it answers the
// picked rows and nothing else.
it.each([
  {
    picked: "two pairs of text values",
    dimensions:
      "channel: fct_orders_base__orders.channel, country: fct_orders_base__orders.shipping_country_code",
    pick: "[rows[0], rows.find((row) => row.channel !== rows[0].channel && row.country !== rows[0].country)]",
  },
  {
    picked: "a null and a value, each with a number",
    dimensions:
      "source: fct_orders_base__orders.landing_utm_source, vat: fct_orders_base__order_lines.vat_rate",
    pick: "[rows.find((row) => row.source === null), rows.find((row) => row.source !== null)]",
  },
  {
    picked: "two months with a gap",
    dimensions: "month: dim_ecommerce_high_level__dates.calendar_date",
    pick: "[rows[0], rows[2]]",
  },
])(
  "narrows a cross-filtered query to $picked",
  async ({ dimensions, pick }) => {
    await stack.freshAllowance();
    const bodies: unknown[] = [];
    const record = (request: { url(): string; postDataJSON(): unknown }) => {
      if (new URL(request.url()).pathname === "/api/v1/query")
        bodies.push(request.postDataJSON());
    };
    const problems: string[] = [];
    const listen = (message: { type(): string; text(): string }) => {
      if (["error", "warning"].includes(message.type()))
        problems.push(message.text());
    };
    page.on("request", record);
    page.on("console", listen);
    try {
      const { picked, narrowed } = await frame.evaluate<{
        picked: Record<string, unknown>[];
        narrowed: Record<string, unknown>[];
      }>(`(async () => {
        const app = Anfra.createApp({ title: "Cross-filter" });
        const aql = "explore { dimensions { ${dimensions} } measures { sales: total_net_sales_excl_vat } }";
        const source = app.createQuery("source", { dataset: "ecommerce_sales", aql });
        const target = app.createQuery("target", { dataset: "ecommerce_sales", aql });
        const months = app.createDateDrill("months", { default: "month" });
        const field = "dim_ecommerce_high_level__dates.calendar_date";
        if (aql.includes(field))
          for (const query of [source, target]) app.mapControl(months, query, { field });
        app.mapCrossFilter(source, target);
        await app.execute();
        if (source.error) throw new Error(source.error.message);
        const byText = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
        const rows = [...source.result.rows].sort(byText);
        const picked = ${pick};
        source.select(picked);
        await app.execute();
        if (target.error) throw new Error(target.error.message);
        return { picked: picked.sort(byText), narrowed: [...target.result.rows].sort(byText) };
      })()`);
      expect(picked).toHaveLength(2);
      expect(narrowed).toEqual(picked);
      expect(bodies.at(-1)).toMatchObject({
        input: {
          filters: [
            {
              or: Array<unknown>(2).fill({
                filters: expect.any(Array) as unknown,
              }),
            },
          ],
          conditions: [],
        },
      });
      expect(problems).toEqual([]);
    } finally {
      page.off("request", record);
      page.off("console", listen);
    }
  },
  60_000,
);

// The source groups by a date's bucket in its own AQL, with no mapped date
// drill, so only the column's `transform` tells the SDK how long the bucket is.
// A date by day has none, and needs none.
it.each(["day", "week", "month", "quarter", "year"])(
  "filters the whole %s a picked bar stands for, grouped in AQL",
  async (grain) => {
    await stack.freshAllowance();
    const { picked, narrowed } = await frame.evaluate<{
      picked: Record<string, unknown>;
      narrowed: Record<string, unknown>[];
    }>(`(async () => {
      const app = Anfra.createApp({ title: "Cross-filter a bucket" });
      const aql = "explore { dimensions { bucket: dim_ecommerce_high_level__dates.calendar_date | ${grain}() } measures { sales: total_net_sales_excl_vat } }";
      const source = app.createQuery("source", { dataset: "ecommerce_sales", aql });
      const target = app.createQuery("target", { dataset: "ecommerce_sales", aql });
      app.mapCrossFilter(source, target);
      await app.execute();
      if (source.error) throw new Error(source.error.message);
      const rows = [...source.result.rows].sort((a, b) => a.bucket.localeCompare(b.bucket));
      const picked = rows[Math.floor(rows.length / 2)];
      source.select([picked]);
      await app.execute();
      if (target.error) throw new Error(target.error.message);
      return { picked, narrowed: target.result.rows };
    })()`);
    expect(narrowed).toEqual([picked]);
  },
  60_000,
);
