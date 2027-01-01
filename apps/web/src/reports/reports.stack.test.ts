// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";
import { loadReportCatalog } from "../../../api/src/access/report-catalog";
import { join } from "node:path";
import {
  chromium,
  expect as playwrightExpect,
  type Browser,
  type BrowserContext,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";

const browserExpect = playwrightExpect.configure({ timeout: 120_000 });
function ownRoutes(context: BrowserContext) {
  const errors: unknown[] = [];
  return {
    route(target: Pick<BrowserContext, "route">) {
      return (...[url, handler]: Parameters<BrowserContext["route"]>) =>
        target.route(url, async (route, request) => {
          try {
            await handler(route, request);
          } catch (error) {
            errors.push(error);
            await route.abort().catch((error: unknown) => errors.push(error));
          }
        });
    },
    async close() {
      for (const page of context.pages())
        await page.unrouteAll({ behavior: "wait" });
      await context.unrouteAll({ behavior: "wait" });
      return errors;
    },
  };
}

declare global {
  interface Window {
    Anfra: {
      theme: {
        scheme: string;
        subscribe(listener: (theme: { scheme: string }) => void): () => void;
      };
    };
    reportTimers?: { id: number; delay: number; pending: boolean }[];
    mountedMarker?: string;
    themeObserved?: string;
  }
}

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
beforeAll(async () => {
  stack = await startStack(join(process.cwd(), "dist"), (project) => {
    const path = join(project, "catalog/reports.json");
    const reports = [...loadReportCatalog(project).values()].map((report) => ({
      ...report,
      og_image: report.path.endsWith("flash.html")
        ? "https://tracker.example/rows.png"
        : report.path.endsWith("profit.html")
          ? "https://reports.test/brand/mark.svg"
          : report.og_image,
      endorsed: report.path.endsWith("flash.html") || report.endorsed,
      audience: [...report.audience, "admin"],
    }));
    writeFileSync(path, JSON.stringify({ reports }));
  });
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser.close();
  await stack.close();
});
it("mounts a fixture report and preserves its frame across theme changes", async () => {
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const page = await context.newPage();
    await page.goto("/reports/fixtures/ecommerce/executive/flash.html");
    await browserExpect(page.locator("h1")).toHaveText("Executive flash");
    const host = page.frameLocator('iframe[title="Report host"]');
    const innerBox = await host.locator("iframe").boundingBox();
    const outerBox = await page
      .locator('iframe[title="Report host"]')
      .boundingBox();
    // The inner frame snaps to whole device pixels, so a fractional outer box
    // differs by under one pixel.
    expect(innerBox).not.toBeNull();
    expect(outerBox).not.toBeNull();
    if (innerBox === null || outerBox === null)
      throw new Error("Report frames must have bounding boxes.");
    expect(Math.abs(innerBox.width - outerBox.width)).toBeLessThan(1);
    expect(Math.abs(innerBox.height - outerBox.height)).toBeLessThan(1);
    const frame = page
      .frameLocator('iframe[title="Report host"]')
      .frameLocator("iframe");
    await browserExpect(frame.locator("canvas").first()).toBeVisible({
      timeout: 60_000,
    });
    await browserExpect(frame.locator(".tile .value").first()).not.toHaveText(
      /^[\s\u2013\u2014-]*$/,
    );
    // The api runs two anfra queries at a time and queues the rest until the
    // request's 30 s deadline. The extra query below waits for the report's
    // own queries to finish, so on a busy machine it does not queue behind
    // them. A section shows a skeleton while its queries run or wait; a query
    // that passed its deadline leaves the section's error showing for good,
    // so the wait is for the skeletons, not for every status to clear.
    await browserExpect(frame.locator(".status .mb-loading")).toHaveCount(0, {
      timeout: 60_000,
    });
    const inner = page.frames().find((frame) => frame.url() === "about:srcdoc");
    if (!inner) throw new Error("No report frame");
    await inner.evaluate(() => {
      window.mountedMarker = "kept";
      window.Anfra.theme.subscribe(
        (theme: { scheme: string }) => (window.themeObserved = theme.scheme),
      );
    });
    const yearly = await inner.evaluate<{
      rows: number;
      columns: string[];
    }>(`(async () => {
      const extra = Anfra.createApp({ title: "Yearly query" });
      const query = extra.createQuery("yearly", { dataset: "ecommerce_sales", aql: "explore { measures { total_net_sales_excl_vat } dimensions { dim_ecommerce_high_level__dates.calendar_date | year() } }" });
      await extra.execute();
      if (query.error) throw new Error(query.error.message);
      return { rows: query.result.rows.length, columns: query.result.columns.map(c => c.semantic_type) };
    })()`);
    expect(yearly.rows).toBeGreaterThan(0);
    expect(yearly.columns).toContain("unknown");
    let queries = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/query") queries++;
    });
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await browserExpect
      .poll(() =>
        host
          .locator("body")
          .evaluate(
            (body) =>
              getComputedStyle(body.ownerDocument.documentElement).colorScheme,
          ),
      )
      .toBe("dark");
    await browserExpect
      .poll(() => inner.evaluate(() => window.Anfra.theme.scheme))
      .toBe("dark");
    expect(await inner.evaluate(() => window.themeObserved)).toBe("dark");
    expect(await inner.evaluate(() => window.mountedMarker)).toBe("kept");
    expect(queries).toBe(0);
  } finally {
    await context.close();
  }
}, 120_000);

it("refuses an invalid image before it can replace the running api's catalog", async () => {
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  const root = join(
    process.cwd(),
    "../../.metrics_book/state/reports",
    `invalid-image-${randomUUID()}`,
  );
  const apps = join(root, "semantic/apps");
  mkdirSync(apps, { recursive: true });
  try {
    writeFileSync(
      join(apps, "_meta.yaml"),
      "apps:\n  flash.html: {audience: [viewer], owner: data@example.com}\n",
    );
    writeFileSync(
      join(apps, "flash.html"),
      '<head><meta property="og:image" content="https://exa mple.com/x.png"></head>',
    );
    const response = await context.request.get("/api/v1/reports");
    expect(response.status()).toBe(200);
    const before = await response.text();
    expect(() =>
      execFileSync(
        "uv",
        [
          "run",
          "python",
          "-c",
          "from pathlib import Path; import sys; from metrics_book.report_catalog import report_catalog_json; report_catalog_json(Path(sys.argv[1]))",
          root,
        ],
        { cwd: join(process.cwd(), "../.."), stdio: "pipe" },
      ),
    ).toThrow(/og:image must be an absolute HTTPS URL/);
    const after = await context.request.get("/api/v1/reports");
    expect(after.status()).toBe(200);
    expect(await after.text()).toBe(before);
    expect(before).not.toContain("exa mple");
  } finally {
    await context.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const REPORTS = [
  "executive/flash",
  "executive/profit",
  "acquisition/acquisition",
  "customers/retention",
  "products/merchandising",
  "products/inventory",
  "site/funnel",
  "operations/operations",
];
it.each(REPORTS)(
  "follows the app theme and exports every query in %s",
  async (report) => {
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      colorScheme: "light",
    });
    const pool = deadlinedPool(roleUrl("migrator"));
    try {
      await pool.query("delete from query_rate");
      expect(
        (
          await context.request.put("/api/v1/me/preferences", {
            headers: { origin: stack.baseURL },
            data: { theme: "dark" },
          })
        ).status(),
      ).toBe(200);
      const page = await context.newPage();
      await page.goto(`/reports/fixtures/ecommerce/${report}.html`);
      const frame = page
        .frameLocator('iframe[title="Report host"]')
        .frameLocator("iframe");
      await browserExpect(frame.locator("canvas").first()).toBeVisible({
        timeout: 60_000,
      });
      const inner = page
        .frames()
        .find((frame) => frame.url() === "about:srcdoc");
      if (!inner) throw new Error("No report frame");
      await browserExpect(frame.locator("html")).toHaveClass(/dark/);
      await browserExpect(frame.locator(".status .mb-loading")).toHaveCount(0, {
        timeout: 60_000,
      });
      let queries = 0;
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/v1/query") queries++;
      });
      for (const scheme of ["light", "dark"] as const) {
        const canvas = frame.locator("canvas").first();
        const before = await canvas.evaluate((canvas: HTMLCanvasElement) =>
          canvas.toDataURL(),
        );
        await page.emulateMedia({
          colorScheme: scheme === "light" ? "dark" : "light",
        });
        const toggle = page.getByRole("button", {
          name: `Switch to ${scheme} mode`,
        });
        if (await toggle.isVisible()) await toggle.click();
        await browserExpect(frame.locator("html")).toHaveClass(
          scheme === "dark" ? /dark/ : /^(?!.*dark)/,
        );
        expect(await inner.evaluate(() => window.Anfra.theme.scheme)).toBe(
          scheme,
        );
        await browserExpect
          .poll(() =>
            canvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL()),
          )
          .not.toBe(before);
        for (const width of [375, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          // The settled page, not a frame mid-redraw: a chart drawn for the
          // last width is redrawn for this one after the resize.
          await browserExpect
            .poll(() =>
              inner.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
            )
            .toBe(true);
          expect(
            await frame.locator("[data-export]").evaluateAll((buttons) =>
              buttons
                .filter((button) => {
                  const parent = button.parentElement;
                  if (!parent) throw new Error("CSV button has no block");
                  return (
                    button.getBoundingClientRect().right >
                      parent.getBoundingClientRect().right + 1 ||
                    button.scrollWidth > button.clientWidth + 1
                  );
                })
                .map((button) => button.getAttribute("data-export")),
            ),
          ).toEqual([]);
          for (const input of await frame
            .locator('input[type="date"]:visible, input[type="month"]:visible')
            .all())
            expect((await input.boundingBox())?.width).toBeGreaterThanOrEqual(
              152,
            );
        }
      }
      // On a phone the lifecycle stages wrap to fit, and the cohort grid scrolls
      // inside its card under its months, which stay put.
      if (report === "customers/retention") {
        await page.setViewportSize({ width: 375, height: 900 });
        const lifecycle = frame
          .locator('[data-anfra-query="byLifecycle"]')
          .locator("..");
        expect(
          await lifecycle.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        const scroll = frame.locator(".grid-table").first().locator("..");
        expect(
          await scroll.evaluate((el) => getComputedStyle(el).overflowX),
        ).toBe("auto");
        const month = scroll.locator("tbody tr > :first-child").first();
        const left = (await month.boundingBox())?.x;
        await scroll.evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
        });
        expect(await scroll.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
        expect((await month.boundingBox())?.x).toBe(left);
      }
      // Every chart is named after its card, takes a Tab stop, and walks its points
      // on the arrow keys with the tooltip a screen reader hears; Escape hides it.
      const charts = await inner.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            ".chart[_echarts_instance_]",
          ),
        ].map((chart) => {
          const heading = chart.closest(".mb-card")?.querySelector("h2");
          return {
            tabIndex: chart.tabIndex,
            role: chart.getAttribute("role"),
            named: (chart.getAttribute("aria-label") ?? "").startsWith(
              `${String(heading?.textContent.replace(/\s+/g, " ").trim())}. `,
            ),
          };
        }),
      );
      expect(charts.length).toBeGreaterThan(0);
      expect(charts).toEqual(
        charts.map(() => ({ tabIndex: 0, role: "img", named: true })),
      );
      const chart = frame.locator(".chart[_echarts_instance_]").first();
      const tip = chart.locator(".chart-tip");
      await chart.focus();
      await page.keyboard.press("ArrowRight");
      await browserExpect(tip).toBeVisible();
      const read = await tip.evaluate((el: HTMLElement) => el.innerText);
      expect(read.trim()).not.toBe("");
      await browserExpect(frame.locator(".spoken")).toHaveText(read);
      await page.keyboard.press("Escape");
      await browserExpect(tip).toBeHidden();
      if (report === "products/inventory")
        await browserExpect(
          frame
            .getByRole("button", {
              name: "Download Sell through rate CSV",
              exact: true,
            })
            .first(),
        ).toBeVisible();
      if (report === "operations/operations")
        await browserExpect(
          frame.getByRole("button", {
            name: "Download Latest day loaded CSV",
            exact: true,
          }),
        ).toBeVisible();
      expect(queries).toBe(0);
      const source = readFileSync(
        join(
          process.cwd(),
          `../../stack/testkit/fixtures/reports/ecommerce/${report}.html`,
        ),
        "utf8",
      );
      // "newest" only sets where the date filter ends and draws nothing, so it
      // has no CSV. A query a reader asks for is declared on that click:
      // Profit's months and compared period, Operations' late orders and
      // Funnel's splits.
      const names = [...source.matchAll(/createQuery\("([^"\n]+)"/g)]
        .map((match) => match[1] ?? "")
        .filter((name) => name !== "newest");
      expect(names.length).toBeGreaterThan(4);
      const exports = () =>
        frame
          .locator("[data-export]")
          .evaluateAll((buttons) =>
            buttons.map((button) => button.getAttribute("data-export")),
          );
      const asked: Record<string, string[]> = {
        "executive/profit": ["statementByPeriod", "statementAgainst"],
        "operations/operations": ["lateOrders"],
        "site/funnel": ["funnelByChannel", "funnelByDevice"],
      };
      const later = asked[report] ?? [];
      // Merchandising declares its Others query once the top brands are known.
      await browserExpect
        .poll(async () => [...new Set(await exports())].sort())
        .toEqual(names.filter((name) => !later.includes(name)).sort());
      if (report === "executive/profit") {
        await frame.locator('[data-columns="month"]').click();
        await browserExpect
          .poll(exports, { timeout: 60_000 })
          .toContain("statementByPeriod");
        await frame.locator('[data-columns="total"]').click();
        await browserExpect.poll(exports).toContain("statement");
        await frame.locator('[data-against="period"]').click();
        await browserExpect
          .poll(exports, { timeout: 60_000 })
          .toContain("statementAgainst");
        await frame.locator('[data-against="year"]').click();
      }
      if (report === "operations/operations") {
        await frame.locator("#on-time-by-month").click();
        await browserExpect
          .poll(exports, { timeout: 60_000 })
          .toContain("lateOrders");
        await browserExpect(
          frame.locator("#late-orders-rows tr").first(),
        ).toBeVisible({ timeout: 60_000 });
        await frame.locator("#late-orders-close").click();
        // The keyboard picks a month too: the last one, then Enter.
        await frame.locator("#on-time-by-month").focus();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        // The axis reads "Oct 26"; the late orders' title, "Oct 2026".
        const [month, year] = (
          await inner.evaluate<string>(
            `echarts.getInstanceByDom(document.getElementById("on-time-by-month")).getOption().xAxis[0].data.at(-1)`,
          )
        ).split(" ");
        await browserExpect(frame.locator("#late-orders-title")).toHaveText(
          `Orders delivered late in ${String(month)} 20${String(year)}`,
        );
        await frame.locator("#late-orders-close").click();
      }
      if (report === "site/funnel") {
        await frame.locator('[data-split="channel"]').click();
        await browserExpect
          .poll(exports, { timeout: 60_000 })
          .toContain("funnelByChannel");
        await frame.locator('[data-split="none"]').click();
      }
      const download = page.waitForEvent("download");
      await frame.locator("[data-export]").first().click();
      const file = await download;
      expect(file.suggestedFilename()).not.toBe("query.csv");
      expect(file.suggestedFilename()).toContain(names[0]);
      const path = join(
        process.cwd(),
        `../../.metrics_book/state/reports/${report.replaceAll("/", "-")}.csv`,
      );
      await file.saveAs(path);
      expect(
        readFileSync(path, "utf8").trim().split("\n").length,
      ).toBeGreaterThan(1);
      await browserExpect(frame.locator("[data-export]").first()).toBeEnabled();
    } finally {
      await context.close();
      await pool.end();
    }
  },
  120_000,
);

// anfra-sdk 0.22's app.execute() aborts and resends a query still on its first run. Merchandising
// declares its Others query when the brand table answers, so with every other query held back
// until then, an execute() at that moment would abort them all.
it("sends each Merchandising query once when the brand table answers first", async () => {
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  const routes = ownRoutes(context);
  const pool = deadlinedPool(roleUrl("migrator"));
  try {
    await pool.query("delete from query_rate");
    let brandAnswered: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      brandAnswered = resolve;
    });
    const brandTable = (body: string) =>
      /dimensions\s*\{[^}]*dim_products_base__products\.brand/.test(body);
    const sent: string[] = [];
    const aborted: string[] = [];
    await routes.route(context)("**/api/v1/query", async (route, request) => {
      const body = request.postData() ?? "";
      sent.push(body);
      if (brandTable(body) || body.includes("newest_day")) {
        await route.continue();
        return;
      }
      await answered;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.continue();
    });
    const page = await context.newPage();
    page.on("response", (response) => {
      const body = response.request().postData() ?? "";
      if (
        new URL(response.url()).pathname === "/api/v1/query" &&
        brandTable(body)
      )
        brandAnswered();
    });
    page.on("requestfailed", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/query")
        aborted.push(request.postData() ?? "");
    });
    await page.goto("/reports/fixtures/ecommerce/products/merchandising.html");
    const frame = page
      .frameLocator('iframe[title="Report host"]')
      .frameLocator("iframe");
    await browserExpect(frame.locator("tr.others")).toBeVisible({
      timeout: 90_000,
    });
    await browserExpect(frame.locator(".status .mb-loading")).toHaveCount(0, {
      timeout: 60_000,
    });
    expect(aborted).toEqual([]);
    expect(sent.length).toBeGreaterThan(4);
    expect(new Set(sent).size).toBe(sent.length);
  } finally {
    const errors = await routes.close();
    await context.close();
    await pool.end();
    expect(errors).toEqual([]);
  }
}, 180_000);

// The queries of Executive flash that the date filter reaches, each sent again on "Last month".
const FLASH_DATED = 9;

/** What the signed-in person's browser may ask in a minute (PAGE_QUESTION_RATE_LIMIT). */
const QUESTIONS = 400;
/**
 * The questions of the signed-in person's own browser: a report's queries,
 * counted in the query bucket under a longer id. The answer warm-up reads
 * beside them as its own service account, under its own limit, and is never
 * counted here.
 */
const PERSON_QUESTIONS =
  "bucket = 'query' and principal_kind = 'person' and principal_id in (select 'questions:' || id from \"user\")";

/**
 * Fills the person's question limit, and the query limit their downloads draw
 * on, in the database's current minute, the window the api counts in, with at
 * least 10 s of it left, so the next click is refused however long the page
 * took to load.
 */
async function fillQueryLimit(pool: ReturnType<typeof deadlinedPool>) {
  const { rows } = await pool.query<{ left: string }>(
    "select 60 - mod(extract(epoch from now()), 60) as left",
  );
  const left = Number(rows[0]?.left);
  if (left < 10)
    await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
  const person = await pool.query<{ id: string }>(
    `delete from query_rate where ${PERSON_QUESTIONS} returning principal_id as id`,
  );
  const questions = person.rows[0]?.id;
  if (questions === undefined)
    throw new Error("The report has asked nothing yet.");
  await pool.query(
    `insert into query_rate (bucket, principal_kind, principal_id, window_start, count)
     select 'query', 'person', id, to_timestamp(floor(extract(epoch from now()) / 60) * 60), count
     from unnest($1::text[], $2::int[]) as filled(id, count)
     on conflict (bucket, principal_kind, principal_id, window_start) do update set count = excluded.count`,
    [
      [questions, questions.slice("questions:".length)],
      [QUESTIONS, 60],
    ],
  );
}

// A retry that succeeds is host.test.ts's; here the limit holds into the next window.
it("retries a real query limit once, then shows it when the limit still holds", async () => {
  const pool = deadlinedPool(roleUrl("migrator"));
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    await pool.query("delete from query_rate");
    const page = await context.newPage();
    await page.goto("/reports/fixtures/ecommerce/executive/flash.html");
    const frame = page
      .frameLocator('iframe[title="Report host"]')
      .frameLocator("iframe");
    await browserExpect(frame.locator("canvas").first()).toBeVisible({
      timeout: 60_000,
    });
    await browserExpect(frame.locator(".status .mb-loading")).toHaveCount(0, {
      timeout: 60_000,
    });
    await fillQueryLimit(pool);
    await pool.query(
      `insert into query_rate (bucket, principal_kind, principal_id, window_start, count) select bucket, principal_kind, principal_id, window_start + interval '1 minute', $1 from query_rate where ${PERSON_QUESTIONS}`,
      [QUESTIONS],
    );
    const attempts: {
      status: number;
      query: string | null;
      started: number;
      received: number;
      wait: number;
    }[] = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/query") {
        const request = response.request();
        const timing = request.timing();
        attempts.push({
          status: response.status(),
          query: request.postData(),
          started: timing.startTime,
          received: timing.startTime + timing.responseStart,
          wait: Number(response.headers()["retry-after"]),
        });
      }
    });
    await frame
      .getByRole("button", { name: "Last month", exact: true })
      .click();
    await browserExpect
      .poll(() => attempts.length, { timeout: 75_000 })
      .toBe(2 * FLASH_DATED);
    expect(
      attempts.slice(0, FLASH_DATED).map((attempt) => attempt.status),
    ).toEqual(Array(FLASH_DATED).fill(429));
    expect(
      attempts.slice(FLASH_DATED).map((attempt) => attempt.status),
    ).toEqual(Array(FLASH_DATED).fill(429));
    // Concurrent refusals can straddle a second and carry different Retry-After values.
    for (const first of attempts.slice(0, FLASH_DATED)) {
      expect(first.query).not.toBeNull();
      expect(first.received).toBeGreaterThanOrEqual(first.started);
      const retried = attempts
        .slice(FLASH_DATED)
        .filter((next) => next.query === first.query);
      expect(retried).toHaveLength(1);
      expect(retried[0]?.started).toBeGreaterThanOrEqual(
        first.received + first.wait * 1000 - 100,
      );
    }
    // The api's Retry-After reaches its window's end: every retry counts in
    // the next one. The answer warm-up's reads count against its own account.
    const counts = await pool.query<{ count: number }>(
      `select count from query_rate where ${PERSON_QUESTIONS} order by window_start`,
    );
    expect(counts.rows.map((row) => row.count)).toEqual([
      QUESTIONS + FLASH_DATED,
      QUESTIONS + FLASH_DATED,
    ]);
    await browserExpect(frame.locator(".status").first()).toContainText(
      /You have reached the query limit.*Try again in \d+ seconds/,
    );
  } finally {
    // The limit is cleared even when the browser fails to close, so the
    // tests after this one start with their full allowance.
    try {
      await context.close();
    } finally {
      try {
        await pool.query("delete from query_rate");
      } finally {
        await pool.end();
      }
    }
  }
}, 150_000);

async function openFlash() {
  const pool = deadlinedPool(roleUrl("migrator"));
  await pool.query("delete from query_rate");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  const page = await context.newPage();
  await page.goto("/reports/fixtures/ecommerce/executive/flash.html");
  const frame = page
    .frameLocator('iframe[title="Report host"]')
    .frameLocator("iframe");
  await browserExpect(frame.locator("canvas").first()).toBeVisible({
    timeout: 60_000,
  });
  await browserExpect(frame.locator(".status .mb-loading")).toHaveCount(0, {
    timeout: 60_000,
  });
  const inner = page.frames().find((frame) => frame.url() === "about:srcdoc");
  if (!inner) throw new Error("No report frame");
  return {
    pool,
    context,
    page,
    frame,
    inner,
    async close() {
      await context.close();
      await pool.query("delete from query_rate");
      await pool.end();
    },
  };
}

it.each([
  [1920, 1080],
  [1280, 800],
  [768, 1024],
  [375, 812],
])(
  "gives a report the whole window under one bar at %i by %i",
  async (width, height) => {
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height },
    });
    try {
      const page = await context.newPage();
      await page.goto("/reports/fixtures/ecommerce/executive/flash.html");
      const host = page.locator('iframe[title="Report host"]');
      await browserExpect(host).toBeVisible();
      const laid = await host.evaluate((frame) => {
        const root = frame.ownerDocument.documentElement;
        const { top, bottom, right } = frame.getBoundingClientRect();
        const bar = frame.ownerDocument
          .querySelector(".fill-bar")
          ?.getBoundingClientRect();
        return {
          under: top - (bar?.bottom ?? 0),
          bottom,
          right,
          scrolls: [
            root.scrollHeight - root.clientHeight,
            root.scrollWidth - root.clientWidth,
          ],
        };
      });
      expect(laid).toEqual({
        under: 0,
        bottom: height,
        right: width,
        scrolls: [0, 0],
      });
      await page
        .getByRole("button", { name: "About Executive flash", exact: true })
        .click();
      await browserExpect(page.getByRole("dialog")).toContainText(
        "semantic/apps/fixtures/ecommerce/executive/flash.html",
      );
    } finally {
      await context.close();
    }
  },
  120_000,
);

it("cancels a query retry timer when the report closes", async () => {
  const report = await openFlash();
  try {
    await report.page.evaluate(() => {
      const start = window.setTimeout.bind(window);
      const clear = window.clearTimeout.bind(window);
      window.reportTimers = [];
      Object.defineProperty(window, "setTimeout", {
        value: (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
          const id = start(handler, delay, ...args);
          window.reportTimers?.push({ id, delay: delay ?? 0, pending: true });
          return id;
        },
      });
      window.clearTimeout = (id) => {
        const timer = window.reportTimers?.find((timer) => timer.id === id);
        if (timer) timer.pending = false;
        clear(id);
      };
    });
    await fillQueryLimit(report.pool);
    // Each refusal counts its own seconds, so one batch can name two waits when
    // the clock passes a full second. The first one here always names another.
    const waits: number[] = [];
    await report.page.route("**/api/v1/query", async (route) => {
      const response = await route.fetch();
      const headers = response.headers();
      if (response.status() === 429) {
        const seconds = Number(headers["retry-after"]);
        headers["retry-after"] = String(waits.length ? seconds : seconds - 5);
        waits.push(Number(headers["retry-after"]) * 1000);
      }
      await route.fulfill({ response, headers });
    });
    const retries = () =>
      report.page.evaluate(
        (delays) =>
          (window.reportTimers ?? []).filter((timer) =>
            delays.includes(timer.delay),
          ),
        waits,
      );
    await report.frame
      .getByRole("button", { name: "Last month", exact: true })
      .click();
    await browserExpect
      .poll(async () => (await retries()).length, { timeout: 15_000 })
      .toBe(FLASH_DATED);
    expect(new Set(waits).size).toBeGreaterThan(1);
    await report.page.getByRole("link", { name: "Home", exact: true }).click();
    await browserExpect(
      report.page.locator('iframe[title="Report host"]'),
    ).toHaveCount(0);
    expect((await retries()).filter((timer) => timer.pending)).toEqual([]);
  } finally {
    await report.close();
  }
}, 90_000);

it("does not retry a real query refusal other than 429", async () => {
  const report = await openFlash();
  try {
    const attempts: number[] = [];
    report.page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/query")
        attempts.push(response.status());
    });
    const result = report.inner.evaluate<string>(`(async () => {
      const app = Anfra.createApp({ title: "Refused query" });
      const query = app.createQuery("invalid", { dataset: "ecommerce_sales", aql: "invalid AQL" });
      try { await query.export(); return "unexpected success"; }
      catch (error) { return error.message; }
    })()`);
    await expect(
      Promise.race([
        result,
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("still waiting");
          }, 5000);
        }),
      ]),
    ).resolves.not.toBe("still waiting");
    expect(await result).not.toBe("unexpected success");
    expect(attempts).toEqual([400]);
  } finally {
    await report.close();
  }
}, 90_000);

it("shows a refused CSV download on the report without starting a download", async () => {
  const report = await openFlash();
  const routes = ownRoutes(report.context);
  try {
    const downloads: string[] = [];
    report.page.on("download", (download) => {
      downloads.push(download.suggestedFilename());
    });
    await routes.route(report.context)(
      "**/api/v1/query-results/*.csv",
      async (route) => {
        await fillQueryLimit(report.pool);
        await route.continue();
      },
    );
    const refused = report.page.waitForResponse((response) =>
      /\/api\/v1\/query-results\/[^/]+\.csv$/.test(
        new URL(response.url()).pathname,
      ),
    );
    await report.frame.locator('[data-export="netSalesByMonth"]').click();
    expect((await refused).status()).toBe(429);
    await browserExpect(
      report.frame.locator(
        '[data-exports="net-sales-by-month-status"] [role="status"]',
      ),
    ).toHaveText("The CSV download failed (429). Try again.");
    expect(downloads).toEqual([]);
  } finally {
    const errors = await routes.close();
    await report.close();
    expect(errors).toEqual([]);
  }
}, 90_000);

it("exports the applied date filter in the CSV", async () => {
  const report = await openFlash();
  try {
    await report.frame
      .getByRole("button", { name: "Last month", exact: true })
      .click();
    await browserExpect(
      report.frame.locator(".status .mb-loading"),
    ).toHaveCount(0, {
      timeout: 60_000,
    });
    const response = report.page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/query",
    );
    const download = report.page.waitForEvent("download");
    await report.frame.locator('[data-export="netSalesByMonth"]').click();
    const answer = await response;
    const dates = await Promise.all(
      ["date-from", "date-to"].map((id) =>
        report.frame.locator(`#${id}`).inputValue(),
      ),
    );
    const request: unknown = answer.request().postDataJSON();
    expect(request).toMatchObject({
      input: { filters: [{ operator: "between", values: dates }] },
    });
    const path = join(
      process.cwd(),
      "../../.metrics_book/state/reports/revision/filtered.csv",
    );
    await (await download).saveAs(path);
    const rows = readFileSync(path, "utf8").trim().split("\n");
    const body: unknown = await answer.json();
    expect(body).toMatchObject({ total_rows: rows.length - 1 });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain(dates[0]?.slice(0, 7));
    await browserExpect(
      report.frame.locator(
        '[data-exports="net-sales-by-month-status"] [role="status"]',
      ),
    ).toHaveText("Download started");
  } finally {
    await report.close();
  }
}, 90_000);

it("keeps report legends, numbers and desktop tables inside their space", async () => {
  const output = join(process.cwd(), "../../.metrics_book/state/report-layout");
  mkdirSync(output, { recursive: true });
  const problems: string[] = [];
  for (const report of REPORTS) {
    const name = report.replaceAll("/", "-");
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width: 375, height: 812 },
    });
    try {
      const page = await context.newPage();
      const frame = page
        .frameLocator('iframe[title="Report host"]')
        .frameLocator("iframe");
      await stack.freshAllowance();
      await page.goto(`/reports/fixtures/ecommerce/${report}.html`);
      await browserExpect(frame.locator("canvas").first()).toBeVisible({
        timeout: 60_000,
      });
      await browserExpect
        .poll(
          () =>
            frame.locator(".status.visible").evaluateAll((nodes) =>
              nodes.map((node) => ({
                block: node.id,
                state: node.firstElementChild?.className,
                message: node.textContent.trim(),
              })),
            ),
          {
            message: `${report} settles before measuring layout`,
            timeout: 60_000,
          },
        )
        .toEqual([]);
      const inner = page
        .frames()
        .find((candidate) => candidate.url() === "about:srcdoc");
      if (!inner) throw new Error("No report frame");
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 812 });
        for (const theme of ["light", "dark"]) {
          await page.setViewportSize({ width, height: 812 });
          // The toggle sits in the drawer on a phone.
          const menu = page.getByRole("button", {
            name: "Open the navigation",
          });
          const shown = await page.evaluate(() =>
            document.documentElement.getAttribute("data-theme"),
          );
          // Decide from the shown theme, never from whether the toggle is
          // visible yet: a busy browser can still be opening the drawer.
          if (shown !== theme) {
            const phone = await menu.isVisible();
            if (phone) await menu.click();
            const [saved] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  new URL(response.url()).pathname ===
                    "/api/v1/me/preferences" &&
                  response.request().method() === "PUT",
                { timeout: 120_000 },
              ),
              page
                .getByRole("button", { name: `Switch to ${theme} mode` })
                .click(),
            ]);
            expect(saved.status(), `saving the ${theme} theme`).toBe(200);
            if (phone) await page.keyboard.press("Escape");
          }
          await browserExpect
            .poll(() => inner.evaluate(() => window.Anfra.theme.scheme))
            .toBe(theme);
          const errors = await inner.evaluate<string[]>(`(() => {
            const errors = [];
            let legends = 0;
            for (const element of document.querySelectorAll('.chart')) {
              const chart = echarts.getInstanceByDom(element);
              if (!chart) continue;
              const model = chart.getModel();
              const legend = model.getComponent('legend');
              if (legend && legend.get('show')) {
                legends++;
                const group = chart.getViewOfComponentModel(legend).group;
                const box = group.getBoundingRect();
                const bottom = group.transformCoordToGlobal(box.x, box.y + box.height)[1];
                const plot = model.getComponent('grid').coordinateSystem.getRect();
                // The top tick needs a full text row above the plot.
                if (bottom + 12 > plot.y) errors.push(element.id + ': legend touches plot or top tick');
              }
              for (const item of chart.getZr().storage.getDisplayList()) {
                if (item.type !== 'tspan' || item.ignore || item.invisible) continue;
                const box = item.getBoundingRect().clone();
                box.applyTransform(item.getComputedTransform());
                if (box.x < -1 || box.x + box.width > chart.getWidth() + 1) errors.push(element.id + ': clipped ' + item.style.text);
              }
            }
            for (const badge of document.querySelectorAll('.tile .mb-change:not([hidden])')) {
              const box = badge.getBoundingClientRect(), tile = badge.closest('.tile').getBoundingClientRect();
              if (box.right > tile.right || box.left < tile.left) errors.push('clipped change: ' + badge.textContent);
            }
            for (const button of document.querySelectorAll('main[data-anfra-label="Merchandising"] [data-export]')) {
              const range = document.createRange();
              range.selectNodeContents(button);
              if (range.getClientRects().length > 1) errors.push('wrapped CSV: ' + button.textContent);
            }
            if (${String(width)} === 1280) for (const table of document.querySelectorAll('table[data-anfra-query="byPlatform"], .grid-table, table[data-anfra-query="byCategory"]')) {
              if (table.scrollWidth > table.parentElement.clientWidth + 1) errors.push('scrolling table: ' + table.dataset.anfraQuery);
            }
            if (legends === 0) errors.push('No legends measured');
            return errors;
          })()`);
          problems.push(
            ...errors.map(
              (error) => `${report} ${String(width)} ${theme}: ${error}`,
            ),
          );
          await page.setViewportSize({
            width,
            height:
              Math.ceil(
                (await inner.evaluate(() => document.body.scrollHeight)) / 0.8,
              ) + 400,
          });
          await inner.locator("body").screenshot({
            path: join(output, `${name}-${theme}-${String(width)}.png`),
          });
        }
      }
      expect(problems, problems.join("; ")).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 900_000);
