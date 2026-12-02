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
