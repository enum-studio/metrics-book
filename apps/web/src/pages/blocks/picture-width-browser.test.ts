// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";
import { PICTURE_MARGIN } from "./block-image";

// A dashboard's tile row has no box of its own (`display: contents`), so only a
// real browser says what width its picture is asked for. It must be the row's.
const path = "/picture-width-test";
/** The picture itself, as the renderer opens it. */
const framePath = "/picture-frame-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = (
    fixture: string,
  ) => `<!doctype html><html lang="en"><head>${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/${fixture}.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "picture-width-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asked = request.url?.split("?")[0];
        if (asked !== path && asked !== framePath) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml(
            asked,
            html(asked === path ? "tiles-hover" : "picture-frame"),
          )
          .then((page) => {
            response.end(page);
          }, next);
      });
    },
  });
  browser = await chromium.launch();
  // Each page's code is compiled on its first visit, which no test should pay.
  for (const first of [path, `${framePath}?kind=guide&width=560`]) {
    const page = await browser.newPage();
    await page.goto(`${vite.origin}${first}`);
    await page
      .locator("[data-block-id]")
      .first()
      .waitFor({ state: "attached" });
    await page.close();
  }
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

it.each([1280, 375])(
  "asks for a tile's picture as wide as its row in a window %i px wide",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 2000 } });
    const asked: unknown[] = [];
    await page.route("**/api/v1/pages/*/export", async (route) => {
      asked.push(route.request().postDataJSON());
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({
          error: "pages.export_block_left_out",
          message: "No.",
        }),
      });
    });
    await page.goto(`${vite.origin}${path}`);
    const row = page.locator(".dashboard-metrics").first();
    await row.locator("[data-kpi-tile] svg").first().waitFor();
    // The tile's own wrapper draws no box.
    expect(
      await row
        .locator("> [data-block]")
        .evaluate((block) => getComputedStyle(block).display),
    ).toBe("contents");
    const real = Math.round((await row.boundingBox())?.width ?? 0);
    expect(real).toBeGreaterThan(160);
    await row.locator("[data-download]").first().click();
    await page.locator("[data-image]").click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toMatchObject({
      format: "png",
      block: "0.0",
      width: real,
      window_width: width,
    });
  },
  30_000,
);

/** The margin the renderer adds to a block's width, from its own source. */
const RUNNER_MARGIN = Number(
  /^PICTURE_MARGIN = (\d+)$/mu.exec(
    readFileSync(
      join(
        import.meta.dirname,
        "../../../../../stack/runner/src/metrics_book_runner/jobs/report_previews.py",
      ),
      "utf8",
    ),
  )?.[1],
);

it("counts one margin in the page and in the renderer", () => {
  expect(RUNNER_MARGIN).toBe(PICTURE_MARGIN);
});

it.each([
  ["guide", 1280, 560],
  ["guide", 1280, 900],
  ["guide", 343 + 2 * PICTURE_MARGIN, 343],
  ["dashboard", 1280, 560],
])(
  "draws a %s's block in a window %i px wide at its own %i px, in an even margin",
  async (kind, windowWidth, width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({
      viewport: { width: windowWidth, height: 900 },
    });
    await page.goto(
      `${vite.origin}${framePath}?kind=${kind}&width=${String(width)}`,
    );
    const frame = page.locator("[data-picture-frame]");
    await frame.waitFor();
    const outer = await frame.boundingBox();
    const block = await frame.locator("[data-block-id]").boundingBox();
    const header = await frame.locator("[data-picture-header]").boundingBox();
    if (!outer || !block || !header) throw new Error("Not drawn");
    expect(outer.width).toBe(width + 2 * RUNNER_MARGIN);
    expect(block.width).toBe(width);
    expect(block.x - outer.x).toBe(RUNNER_MARGIN);
    expect(header.x - outer.x).toBe(RUNNER_MARGIN);
    expect(header.y - outer.y).toBe(RUNNER_MARGIN);
    expect(outer.y + outer.height - (block.y + block.height)).toBeCloseTo(
      RUNNER_MARGIN,
      1,
    );
    // The page's own surface, and nothing beside the block pushed off it.
    expect(
      await frame.evaluate((element) => {
        const probe = document.createElement("div");
        probe.style.background = "var(--mb-surface)";
        element.append(probe);
        const surface = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return getComputedStyle(element).backgroundColor === surface;
      }),
    ).toBe(true);
    await page.close();
  },
  30_000,
);

it("scrolls a picture nearly as tall as the renderer's window wholly into it", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width: 391, height: 800 } });
  await page.goto(`${vite.origin}${framePath}?kind=guide&width=343`);
  const frame = page.locator("[data-picture-frame]");
  await frame.waitFor();
  await page.addStyleTag({
    content:
      "body { padding-block: 100px } [data-picture-frame] { height: 786px; overflow: hidden }",
  });
  // As a screenshot of the element scrolls to it.
  await frame.scrollIntoViewIfNeeded();
  const box = await frame.boundingBox();
  if (!box) throw new Error("Not drawn");
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(800);
  await page.close();
}, 30_000);

// A slide holds a screenshot of the block as it stands on the screen, and a
// PDF prints it, so only a real browser says what a reader of the file sees.
it.each([
  ["pptx", "screen"],
  ["pdf", "print"],
] as const)(
  "draws a chart with no control for a %s, and names its metric",
  async (format, media) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    const points = (...values: number[]) => ({
      columns: [
        {
          name: "value",
          adhoc: true,
          fieldName: "value",
          isMeasure: true,
          label: "value",
        },
      ],
      result: {
        fields: ["bucket", "value"],
        records: values.map((value, at) => [
          `2026-${String(9 + at).padStart(2, "0")}-01`,
          value,
        ]),
      },
      result_id: "result",
      next_cursor: null,
      has_more: false,
      total_rows: values.length,
    });
    await page.route("**/api/v1/pages/guides/areas/read*", (route) =>
      route.fulfill({
        contentType: "application/x-ndjson",
        body: [
          { block: "0.0", part: "trend:0:current", answer: points(10, 30, 20) },
          {
            block: "0.0",
            part: "trend:0:comparison",
            answer: points(8, 9, 12),
          },
          { done: true, queries: 2, timings: [] },
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
      }),
    );
    await page.emulateMedia({ media });
    await page.goto(`${vite.origin}${framePath}?format=${format}`);
    const block = page.locator("[data-block=trend]");
    await page.locator("body[data-page-settled]").waitFor({ timeout: 15_000 });
    if (process.env["MB_SHOTS_DIR"])
      await block.screenshot({
        path: join(process.env["MB_SHOTS_DIR"], `${format}-trend.png`),
      });
    const controls = block.locator(
      "button:not(.explained-name), select, input, a[download], [role=tab], [role=tablist], .mb-segmented",
    );
    expect(await controls.filter({ visible: true }).count()).toBe(0);
    const name = block.locator("[data-picture-choice]");
    expect(await name.isVisible()).toBe(true);
    expect(await name.textContent()).toBe("Net sales");
    // The row the buttons had is gone with them: the name leads the block.
    const top = (await block.boundingBox())?.y ?? 0;
    expect((await name.boundingBox())?.y).toBeCloseTo(top, 0);
    await page.close();
  },
  30_000,
);
