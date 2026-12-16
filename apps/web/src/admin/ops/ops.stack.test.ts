// @vitest-environment node
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import {
  chromium,
  expect as browserExpect,
  type Browser,
} from "@playwright/test";
import { beforeAll, afterAll, expect, it } from "vitest";
import { createApi, read } from "../../api/client";
import { dateTime } from "./format";
import { startStack } from "../../../scripts/check-ui-stack";
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  stack = await startStack(resolve("dist"), undefined, false, true);
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});
it("reads usage, navigates ranges, downloads chart numbers and saves seeded screenshots", async () => {
  if (!stack || !browser) throw new Error("Operations stack did not start");
  const output = resolve("../../.metrics_book/state/i-2kki");
  await mkdir(output, { recursive: true });
  for (const [width, colorScheme, ranges] of [
    [1280, "light", ["24h", "7d", "31d"]],
    [375, "light", ["31d"]],
    [1280, "dark", ["31d"]],
  ] as const) {
    for (const range of ranges) {
      const context = await browser.newContext({
        baseURL: stack.baseURL,
        storageState: stack.storageState,
        viewport: { width, height: 900 },
        colorScheme,
      });
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const reports = ["doctor", "runs/last_passed", "queries"].map((name) =>
          page.waitForResponse(
            (answer) =>
              new URL(answer.url()).pathname === `/api/v1/ops/${name}`,
          ),
        );
        const response = page.waitForResponse(
          (answer) => new URL(answer.url()).pathname === "/api/v1/ops/usage",
        );
        await page.goto(`/admin/ops?range=${range}`);
        const usageResponse = await response;
        expect(usageResponse.status()).toBe(200);
        const client = createApi({
          baseUrl: stack.baseURL,
          fetch: async (request) => {
            const answer = await context.request.get(request.url);
            return new Response(await answer.text(), {
              status: answer.status(),
              headers: answer.headers(),
            });
          },
        });
        const usage = await read(
          client.GET("/api/v1/ops/usage", {
            params: { query: { range } },
          }),
        );
        const answers = await Promise.all(reports);
        for (const answer of answers) expect(answer.status()).toBe(200);
        const queryResponse = answers[2];
        if (!queryResponse || !usage.data_up_to)
          throw new Error("Missing seeded operations summary");
        // The seeded queries set 610 ms; the stack's own live ones count too
        // and raise it on a busy machine.
        const queries = (await queryResponse.json()) as {
          window: { p95_ms: number };
        };
        expect(queries.window.p95_ms).toBeGreaterThanOrEqual(610);
        // The headline names now and the peak with its time.
        await browserExpect(page.locator("[data-ops-headline]")).toContainText(
          /% now · peak \d+% at /,
        );
        // CSS turns the table into cards on a phone; the element stays a table.
        const containers = page.locator('table[aria-label="CPU by container"]');
        const names = await containers.locator("tbody tr th").allTextContents();
        expect(names.length).toBeGreaterThan(0);
        expect(names).toEqual(
          ["postgres", "anfra", "api", "jobs", "monitoring", "cerbos"].filter(
            (name) => names.includes(name),
          ),
        );
        await browserExpect(
          page.locator('main [role="img"] svg text').filter({
            hasText: "% of VM cores",
          }),
        ).toHaveCount(1);
        await browserExpect(
          page.getByRole("img", { name: /over the last/ }),
        ).toHaveCount(1);
        if (width === 1280 && colorScheme === "light" && range === "7d") {
          const cpu = page.locator('main [role="img"]');
          await cpu.scrollIntoViewIfNeeded();
          const points = usage.cpu[0]?.points;
          const point = points?.find((point) =>
            usage.chain_runs.some(
              (run) =>
                run.end !== null &&
                Date.parse(point.at) >= Date.parse(run.start) &&
                Date.parse(point.at) <= Date.parse(run.end),
            ),
          );
          const first = points?.[0];
          const last = points?.at(-1);
          const box = await cpu.boundingBox();
          if (!point || !first || !last || !box)
            throw new Error("No chain-run CPU sample");
          const fraction =
            (Date.parse(point.at) - Date.parse(first.at)) /
            (Date.parse(last.at) - Date.parse(first.at));
          // hover waits for the scrolled chart to settle; a bare mouse move
          // right after scrolling can reach the page before the chart does.
          await cpu.hover({
            position: { x: 64 + fraction * (box.width - 88), y: 100 },
          });
          await browserExpect(cpu).toContainText("chain run");
          await browserExpect(cpu).toContainText(dateTime(point.at));
          await page.screenshot({
            path: resolve(output, "ops-1280-tooltip.png"),
          });
          await page.mouse.move(0, 0);
        }
        const download = page.waitForEvent("download");
        await page
          .getByRole("link", { name: "Download CPU CSV", exact: true })
          .click();
        expect((await download).suggestedFilename()).toBe(`cpu-${range}.csv`);
        await browserExpect(page).toHaveURL(new RegExp(`range=${range}`));
        const rangeLabel = { "24h": "24 h", "7d": "7 days", "31d": "31 days" }[
          range
        ];
        await browserExpect(
          page
            .getByRole("navigation", { name: "Range" })
            .getByRole("link", { name: rangeLabel, exact: true }),
        ).toHaveAttribute("aria-current", "page");
        await browserExpect(page.locator("[data-loading]")).toHaveCount(0);
        await browserExpect(
          page.getByRole("heading", { name: "Health checks", exact: true }),
        ).toBeVisible();
        // The chart settles to its container just after its first draw.
        await browserExpect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
          .toBeLessThanOrEqual(width);
        const measure = async (name: string) => {
          await page
            .getByRole("navigation", { name: "Measure" })
            .getByRole("link", { name, exact: true })
            .click();
          await browserExpect(
            page
              .getByRole("navigation", { name: "Measure" })
              .getByRole("link", { name, exact: true }),
          ).toHaveAttribute("aria-current", "page");
        };
        await measure("Queries");
        await browserExpect(page.locator('main [role="img"]')).toContainText(
          "Strictest budget 800 ms",
        );
        await browserExpect(
          page.locator('main [role="img"] svg'),
        ).toContainText(`Queries / ${range === "31d" ? "day" : "hour"}`);
        await measure("Disk");
        await browserExpect(page.locator("[data-ops-headline]")).toContainText(
          /used \(\d+%\) · (full|no forecast)/,
        );
        await browserExpect(
          page.locator('main [role="img"] svg path[stroke-dasharray]').first(),
        ).toBeAttached();
        if (range === "31d") {
          expect(usage.queries_step_seconds).toBe(86400);
          expect(usage.queries.length).toBeLessThanOrEqual(32);
          const draw = async () => {
            const roles = await page.evaluate(() => {
              const style = getComputedStyle(document.documentElement);
              return {
                previous: style.getPropertyValue("--mb-previous").trim(),
                surface: style.getPropertyValue("--mb-surface-raised").trim(),
              };
            });
            return page.locator('main [role="img"] svg path').evaluateAll(
              (paths, roles) =>
                paths.map((path) => ({
                  band:
                    path.getAttribute("fill") === roles.previous &&
                    path.getAttribute("stroke") === roles.previous,
                  separator: path.getAttribute("stroke") === roles.surface,
                  stroke: Number.parseFloat(getComputedStyle(path).strokeWidth),
                  width: path.getBoundingClientRect().width,
                })),
              roles,
            );
          };
          for (const name of ["CPU", "Memory"]) {
            await measure(name);
            // The chart draws its bands after the measure switches, later on a busy machine.
            let paths = await draw();
            await browserExpect
              .poll(
                async () => {
                  paths = await draw();
                  return paths.filter((path) => path.band && path.width > 0)
                    .length;
                },
                { timeout: 30_000 },
              )
              .toBeGreaterThan(20);
            const bands = paths.filter((path) => path.band && path.width > 0);
            expect(bands.length).toBeGreaterThan(20);
            expect(bands.every((path) => path.stroke >= 1)).toBe(true);
            expect(
              paths.filter((path) => path.separator && path.stroke > 0),
            ).toEqual([]);
          }
        }
        await measure("CPU");
        if (width === 1280) {
          // A failing check is one amber block; the passing ones one line.
          // The version's row speaks for several checks, so it may say more.
          const failing = await page
            .locator(".ops-fail:not([data-check=version])")
            .evaluateAll((rows) =>
              rows.map((row) => ({
                height: row.getBoundingClientRect().height,
                text: row.textContent,
              })),
            );
          expect(failing.filter((row) => row.height > 88)).toEqual([]);
          await browserExpect(page.locator(".ops-pass summary")).toContainText(
            / of \d+ checks pass · /,
          );
        }
        expect(errors).toEqual([]);
        await page.screenshot({
          path: resolve(
            output,
            `ops-${String(width)}-${colorScheme}-${range}.png`,
          ),
          fullPage: true,
        });
        if (range === "7d") {
          const longest = page
            .getByRole("navigation", { name: "Range" })
            .getByRole("link", { name: "31 days", exact: true });
          await longest.click();
          await browserExpect(page).toHaveURL(/range=31d/);
          await browserExpect(longest).toHaveAttribute("aria-current", "page");
        }
      } finally {
        await context.close();
      }
    }
  }
}, 180_000);
it("keeps the navigation and its account row in the window while the page scrolls", async () => {
  if (!stack || !browser) throw new Error("Operations stack did not start");
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    await page.goto("/admin/ops?range=24h");
    await browserExpect(
      page.getByRole("heading", { name: "Health checks", exact: true }),
    ).toBeVisible();
    // The checks fold to one line, so the page is taller than the window
    // only once the load chart is in.
    await browserExpect(
      page.getByRole("img", { name: /over the last/ }),
    ).toBeVisible();
    const navigation = page.getByRole("complementary", { name: "Navigation" });
    const account = navigation.getByText("dev@metrics-book.test");
    for (const height of [800, 420]) {
      await page.setViewportSize({ width: 1280, height });
      await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
      });
      await browserExpect
        .poll(() => page.evaluate(() => window.scrollY))
        .toBeGreaterThan(0);
      const column = await navigation.boundingBox();
      // Chromium rounds a sticky edge by a fraction of a CSS pixel.
      expect(column?.y).toBeCloseTo(0, 0);
      expect(column?.height).toBe(height);
      const row = await account.boundingBox();
      expect(row?.y).toBeGreaterThan(height - 64);
      expect((row?.y ?? 0) + (row?.height ?? 0)).toBeLessThanOrEqual(height);
      await page.screenshot({
        path: resolve(
          "../../.metrics_book/state/i-2kki",
          `ops-1280-scrolled-${String(height)}.png`,
        ),
      });
    }
  } finally {
    await context.close();
  }
}, 60_000);
it("shows a new version's first jobs as calm progress, and a failed one as a warning", async () => {
  if (!stack || !browser) throw new Error("Operations stack did not start");
  const output = resolve("../../.metrics_book/state/i-2kki");
  await mkdir(output, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const)
    for (const [state, setup] of [
      ["running", { status: "running", error: null, step: null }],
      [
        "failed",
        {
          status: "failed",
          error: "dbt_build_failed",
          step: "model.ecommerce.fct_order_lines",
        },
      ],
    ] as const) {
      const context = await browser.newContext({
        baseURL: stack.baseURL,
        storageState: stack.storageState,
        colorScheme,
      });
      try {
        const page = await context.newPage();
        // The stack's own answer, with where the version stands replaced.
        await page.route("**/api/v1/ops/doctor", async (route) => {
          const answer = await route.fetch();
          const report = (await answer.json()) as {
            git_sha: string;
            items: { kind: string }[];
            checks: { field: string; passed: boolean }[];
          };
          const waiting = report.checks
            .map((check) => check.field)
            .filter((field) =>
              /^(catalog|deployment|first_job|transform_.*)$/.test(field),
            );
          await route.fulfill({
            response: answer,
            json: {
              ...report,
              checks: report.checks.map((check) =>
                waiting.includes(check.field)
                  ? {
                      ...check,
                      passed: false,
                      evidence: "missing",
                      value: null,
                    }
                  : check,
              ),
              items: [
                ...report.items.filter((item) => item.kind !== "version_setup"),
                {
                  kind: "version_setup",
                  name: report.git_sha,
                  values: {
                    ...setup,
                    job: "chain",
                    run_id: null,
                    since: new Date().toISOString(),
                    checks: waiting.join(","),
                  },
                },
              ],
            },
          });
        });
        for (const width of [1920, 1280, 768, 375]) {
          await page.setViewportSize({ width, height: 1600 });
          await page.goto("/admin/ops?range=24h");
          const row = page.locator("[data-check=version]");
          await browserExpect(row).toBeVisible();
          await browserExpect(row).toHaveClass(
            state === "running" ? /ops-busy/ : /ops-fail/,
          );
          for (const field of ["catalog", "deployment", "first_job"])
            await browserExpect(
              page.locator(`[data-check=${field}]`),
            ).toHaveCount(0);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          await page.locator(".ops-checks").screenshot({
            path: resolve(
              output,
              `version-${state}-${String(width)}-${colorScheme}.png`,
            ),
          });
        }
      } finally {
        await context.close();
      }
    }
}, 120_000);
