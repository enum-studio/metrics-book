// @vitest-environment node
import { join } from "node:path";
import { chromium, type Browser, type Request } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";

// A page read while the pointer rests on its link, from the browser to
// usage_rollup(): a hover is no use of the page or of what it shows, and a
// click after one opens the page on that read and counts one visit.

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

it("counts nothing for a hover, and one visit for a hover then a click and for a plain click", async () => {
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
    const failed: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/v1/pages/"))
        asked.push(
          `${request.method()} ${decodeURIComponent(pathname.slice(14))}`,
        );
    });
    page.on("response", (response) => {
      if (response.status() >= 400) failed.push(response.url());
    });
    /**
     * The whole answer to a request, with a limit, which response.finished()
     * has not. A page's read comes in pieces, and leaving early cancels it.
     */
    const landed = async (suffix: string) => {
      const asks = (each: Request) =>
        decodeURIComponent(new URL(each.url()).pathname).endsWith(suffix);
      const request = await Promise.race([
        page.waitForEvent("requestfinished", {
          predicate: asks,
          timeout: 60_000,
        }),
        // Chromium reports a `no-store` body the app read to its end through
        // a stream reader as aborted. One really cut short would be asked for
        // again on the click, which the list of requests below refuses.
        page.waitForEvent("requestfailed", {
          predicate: async (each) =>
            asks(each) &&
            suffix.endsWith("/read") &&
            each.failure()?.errorText === "net::ERR_ABORTED" &&
            (await each.response())?.status() === 200,
          timeout: 60_000,
        }),
      ]);
      const response = await request.response();
      if (response === null) throw new Error(`No answer for ${suffix}`);
      return response;
    };
    const link = (to: string) =>
      page.locator(`a[href^="/pages/${to}"]`).first();
    const usage = async () => {
      await jobs.query("select usage_rollup('0 seconds')");
      const { rows: pages } = await db.query<{
        key: string;
        reads: number;
        people: number;
      }>(
        `select resource_key as key, sum(reads)::integer as reads, max(people)::integer as people
          from usage_day where resource_kind='page' and resource_key = any($1) and door='web'
          group by 1 order by 1`,
        [[PAGE, OTHER]],
      );
      const { rows: figures } = await db.query<{ reads: number }>(
        "select coalesce(sum(reads), 0)::integer as reads from usage_day where resource_kind='metric' and door='web'",
      );
      return { pages, figures: figures[0]?.reads ?? 0 };
    };

    await page.goto("/");
    await link(PAGE).waitFor();
    await page.waitForLoadState("networkidle");
    const before = await usage();
    expect(before.pages).toEqual([]);

    const read = landed(`/pages/${PAGE}/read`);
    await link(PAGE).hover();
    const answer = await read;
    expect(answer.request().headers()["x-page-prefetch"]).toBeDefined();
    expect(answer.status()).toBe(200);
    await page.waitForLoadState("networkidle");
    await page.mouse.move(1279, 899);
    expect(await usage()).toEqual(before);

    const visited = landed("/api/v1/me/recents");
    const opened = landed(`/pages/${PAGE}/opened`);
    await link(PAGE).click();
    expect(await (await opened).json()).toEqual({ opened: true });
    await visited;
    await page.waitForLoadState("networkidle");
    // The click showed what the hover read: one definition, one read.
    expect(asked).toEqual([
      `GET ${PAGE}`,
      `POST ${PAGE}/read`,
      `POST ${PAGE}/opened`,
    ]);
    const clicked = await usage();
    expect(clicked.pages).toEqual([{ key: PAGE, reads: 1, people: 1 }]);
    expect(clicked.figures).toBeGreaterThan(before.figures);

    const plain = landed("/api/v1/me/recents");
    await link(OTHER).click();
    await plain;
    await page.waitForLoadState("networkidle");
    expect((await usage()).pages).toEqual([
      { key: PAGE, reads: 1, people: 1 },
      { key: OTHER, reads: 1, people: 1 },
    ]);
    expect(failed).toEqual([]);
  } finally {
    await context.close();
    await jobs.end();
    await db.end();
  }
}, 180_000);
