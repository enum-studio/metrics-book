// @vitest-environment node
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Page,
  type Request,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";

// What one person's clicks add to a page's usage, from the browser to
// usage_rollup(): a visit counts once, however the page got its answers, and
// the number of people is the same as when every request counted.

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
beforeAll(async () => {
  stack = await startStack(join(process.cwd(), "dist"));
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser.close();
  await stack.close();
});

const PAGE = "operations/orders";
const OTHER = "products/overview";

it("counts a page visit once: a click, a filter change, a return from the tab's own answers and a reload", async () => {
  const jobs = deadlinedPool(roleUrl("jobs_rw"), 30_000);
  const db = deadlinedPool(roleUrl("migrator"), 5000);
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width: 1280, height: 900 },
  });
  try {
    const page = await context.newPage();
    const asked: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/pages/"))
        asked.push(
          `${request.method()} ${decodeURIComponent(pathname.slice(14))}`,
        );
    });
    /** Does something and waits for the whole answer to what it sends. */
    const until = async (act: () => Promise<unknown>, suffix: string) => {
      // Not response.finished(), which has no time limit. A page's read comes
      // in pieces, and leaving before the last one cancels it.
      const asks = (request: Request) =>
        decodeURIComponent(new URL(request.url()).pathname).endsWith(suffix);
      const done = Promise.race([
        page.waitForEvent("requestfinished", {
          predicate: asks,
          timeout: 60_000,
        }),
        // The app reads a page's answer to its end, yet Chromium reports it as
        // aborted: version 156 does so for every `no-store` body read through
        // a stream reader. Only that event, on that read answered with a 200,
        // counts as its end.
        page.waitForEvent("requestfailed", {
          predicate: async (request) =>
            asks(request) &&
            suffix.endsWith("/read") &&
            request.failure()?.errorText === "net::ERR_ABORTED" &&
            (await request.response())?.status() === 200,
          timeout: 60_000,
        }),
      ]);
      await act();
      const response = await (await done).response();
      expect(response?.status()).toBe(200);
      await page.waitForLoadState("networkidle");
    };
    const link = (to: string) =>
      page.locator(`a[href^="/pages/${to}"]`).first();
    const visit = (to: string) =>
      until(() => link(to).click(), "/api/v1/me/recents");
    const usage = async () => {
      await jobs.query("select usage_rollup('0 seconds')");
      const { rows } = await db.query<{ reads: number; people: number }>(
        `select sum(reads)::integer as reads, max(people)::integer as people
          from usage_day where resource_kind='page' and resource_key=$1 and door='web'`,
        [PAGE],
      );
      return rows[0];
    };

    await page.goto("/");
    await link(PAGE).waitFor();
    await visit(PAGE);
    const click = await usage();
    expect(asked).toContain(`GET ${PAGE}`);
    expect(asked).toContain(`POST ${PAGE}/read`);

    await until(() => pickPeriod(page), `/pages/${PAGE}/read`);
    const filter = await usage();

    await visit(OTHER);
    asked.length = 0;
    await visit(PAGE);
    // The tab still held every answer, so the api heard of no page at all.
    expect(asked.filter((each) => each.includes(PAGE))).toEqual([]);
    const back = await usage();

    await until(() => page.reload(), "/api/v1/me/recents");
    const reload = await usage();

    expect({ click, filter, back, reload }).toEqual({
      click: { reads: 1, people: 1 },
      filter: { reads: 1, people: 1 },
      back: { reads: 2, people: 1 },
      reload: { reads: 3, people: 1 },
    });
  } finally {
    await context.close();
    await jobs.end();
    await db.end();
  }
}, 180_000);

async function pickPeriod(page: Page) {
  await page.locator('[data-filter="period"]').click();
  await page.getByRole("button", { name: /^Last 30 days$/iu }).click();
}
