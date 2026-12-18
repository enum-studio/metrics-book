// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../../shell/test-palettes";
import { startTestVite } from "../../../test-vite-server";

let browser: Browser | undefined;
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
beforeAll(async () => {
  const path = "/waterfall-test";
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head><body><div id="root"></div><script type="module" src="/src/pages/blocks/waterfall/waterfall.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "waterfall-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml(path, html)
          .then((page) => response.end(page), next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

it.each([1920, 1280, 768, 375])(
  "shows the governed amounts without overlap at %i pixels",
  async (width) => {
    if (!browser || !vite) throw new Error("Browser setup incomplete");
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const shoot = async (suffix: string) => {
      const dir = process.env["MB_SHOTS_DIR"];
      if (!dir) return;
      await mkdir(dir, { recursive: true });
      await page.locator("figure").screenshot({
        path: join(dir, `waterfall-${String(width)}-${suffix}.png`),
      });
    };
    try {
      await page.goto(vite.origin + "/waterfall-test");
      await page
        .getByRole("heading", { name: "18,675 units in stock on 31 Mar" })
        .waitFor({ timeout: 15_000 })
        .catch(async () => {
          throw new Error(
            [await page.locator("body").innerText(), ...errors].join("\n"),
          );
        });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const plot = page.getByRole("group", { name: "Waterfall chart" });
      // Beside the table from 56rem, above it from 35rem, else the table alone.
      expect(await plot.isVisible()).toBe(width >= 768);
      expect(await page.locator("tbody tr").count()).toBe(10);
      if (width === 768) {
        const chart = await plot.boundingBox();
        const table = await page.locator("table").boundingBox();
        if (!chart || !table) throw new Error("Missing waterfall or table");
        expect(chart.y + chart.height).toBeLessThanOrEqual(table.y);
      }
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => {
          document.documentElement.classList.toggle("dark", theme === "dark");
          document.documentElement.dataset.theme = theme;
        }, theme);
        if (width >= 1280) {
          const bar = page.locator("[data-bar]").nth(3);
          const row = page.locator("tbody tr").nth(3);
          await bar.hover();
          expect(await row.getAttribute("data-active")).toBe("true");
          await page.mouse.move(0, 0);
          await row.focus();
          expect(await bar.getAttribute("data-active")).toBe("true");
          await page.getByRole("button", { name: "From zero" }).click();
          expect(await page.locator(".mb-waterfall-baseline").count()).toBe(0);
          const heights = await page
            .locator("[data-bar] rect")
            .evaluateAll((rects) =>
              rects.map((rect) => rect.getBoundingClientRect().height),
            );
          expect((heights[1] ?? 0) / (heights.at(-1) ?? 1)).toBeCloseTo(
            1920 / 18675,
            4,
          );
          await shoot(`${theme}-zero`);
          await page.getByRole("button", { name: "Zoomed" }).click();
          expect(
            await page.locator(".mb-waterfall-baseline").textContent(),
          ).toMatch(/Axis starts at/);
          expect(
            await page
              .locator(".mb-waterfall-amount")
              .evaluateAll((items) =>
                items.every((item) => item.clientWidth >= item.scrollWidth),
              ),
          ).toBe(true);
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await shoot(theme);
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("stacks the plot above the table on A4 paper without interactive controls", async () => {
  if (!browser || !vite) throw new Error("Browser setup incomplete");
  const page = await browser.newPage({
    viewport: { width: 673, height: 1000 },
  });
  try {
    await page.emulateMedia({ media: "print" });
    await page.goto(vite.origin + "/waterfall-test#pdf");
    const plot = page.getByRole("group", { name: "Waterfall chart" });
    await plot.waitFor({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const chart = await plot.boundingBox();
    const table = await page.locator("table").boundingBox();
    if (!chart || !table) throw new Error("Missing waterfall or table");
    expect(chart.y + chart.height).toBeLessThanOrEqual(table.y);
    expect(await plot.locator("[data-bar]").count()).toBe(10);
    expect(await page.locator("tbody tr").count()).toBe(10);
    expect(await page.locator(".mb-waterfall-baseline").isVisible()).toBe(true);
    expect(await page.locator('[aria-label="Chart scale"]').count()).toBe(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(673);
    const dir = process.env["MB_SHOTS_DIR"];
    if (dir) {
      await mkdir(dir, { recursive: true });
      await page
        .locator("figure")
        .screenshot({ path: join(dir, "waterfall-a4.png") });
    }
  } finally {
    await page.close();
  }
}, 60_000);
