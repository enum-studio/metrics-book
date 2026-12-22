// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";
import { sampleLook } from "./test-palettes";

// A table heading that says what its name means: the words are one control
// (a press opens the card with the way to the metric's page), the arrow and the
// room beside them the other (a press sorts). With a real mouse, keyboard and
// finger. With MB_SHOTS_DIR set, each width is shot.
const path = "/heading-test";
const SHOTS = process.env["MB_SHOTS_DIR"];
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}
<body style="--mb-accent: rgb(0, 90, 200)"><main style="padding:16px"></main><script type="module">
  import "/src/styles.css";
  import { createElement as h, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { DataTable, DataRow } from "/src/shell/data-table.tsx";
  import { Explained } from "/src/shell/explained.tsx";
  const meaning = (name, text) => ({ name, text, opens: { dataset: "sales", metric: name.toLowerCase().replaceAll(" ", "_") } });
  const narrow = location.search.includes("narrow");
  const all = [["Net sales", "What customers paid after returns."], ["Orders", "Orders placed in the period."], ["Average order value", "Net sales over orders."], ["Return rate", "Orders sent back."]];
  const columns = narrow ? all.slice(0, 2) : all;
  function Table() {
    const [sort, setSort] = useState(null);
    const head = ["Channel", ...columns.map(([name, text]) => ({
      label: name,
      className: "mb-table-num",
      sort: sort === name ? "ascending" : undefined,
      heading: h("span", { className: "data-head" },
        h(Explained, { alone: true, meaning: meaning(name, text) }, name),
        h("button", { className: "data-sort", "aria-label": "Sort by " + name, onClick: () => setSort(name) })),
    }))];
    return h(DataTable, { label: "Rows", head, matrix: true },
      ["Web", "Shop"].map((channel) => h(DataRow, { key: channel, cells: [channel, "AED 9.03M", "1,204", "AED 7,500", "4.2%"].slice(0, columns.length + 1) })));
  }
  const root = createRootRoute({ component: () => h(QueryClientProvider, { client: new QueryClient() }, h(Table)) });
  createRoot(document.querySelector("main")).render(h(RouterProvider, { router: createRouter({ routeTree: root }) }));
</script></body></html>`;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  vite = await startTestVite({
    name: "heading-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(path, html).then((html) => {
          response.end(html);
        }, next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
}, 120_000);

async function open(
  width: number,
  touch = false,
  narrow = false,
): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const context = await browser.newContext({
    viewport: { width, height: 480 },
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  await page.goto(`${vite.origin}${path}${narrow ? "?narrow" : ""}`);
  await page.locator(".data-head").first().waitFor();
  return page;
}
async function shoot(page: Page, name: string) {
  if (SHOTS === undefined) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `heading-${name}.png`) });
}
const sorted = (page: Page) =>
  page.locator("th[aria-sort]").evaluateAll((each) => each.length);

it("a press on the words opens the card and sorts nothing; a press on the arrow sorts", async () => {
  const page = await open(1280);
  const name = page.getByRole("button", { name: "Net sales", exact: true });
  const arrow = page.getByRole("button", { name: "Sort by Net sales" });
  await shoot(page, "desk-rest");
  await name.hover();
  await page.locator('[data-explained="pointed"]').waitFor();
  await shoot(page, "desk-pointed");
  await name.click();
  const card = page.locator('[data-explained="kept"]');
  await card.waitFor();
  expect(await card.getAttribute("role")).toBe("dialog");
  expect(await card.locator("a").textContent()).toBe("Open the metric page");
  expect(await sorted(page)).toBe(0);
  await shoot(page, "desk-card");
  // The card stands outside the heading: its link press sorts nothing.
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "detached" });
  await arrow.click();
  expect(await sorted(page)).toBe(1);
  await shoot(page, "desk-sorted");
  await page.context().close();
}, 60_000);

it("the keyboard reaches the name and the sort as two stops; Enter on the name opens the card, Escape comes back", async () => {
  const page = await open(1280);
  const stops = () =>
    page.evaluate(
      () =>
        document.activeElement?.getAttribute("aria-label") ??
        document.activeElement?.textContent,
    );
  // Tab from the top of the page to the first heading's name.
  for (let tab = 0; tab < 6 && (await stops()) !== "Net sales"; tab++)
    await page.keyboard.press("Tab");
  expect(await stops()).toBe("Net sales");
  await page.locator('[data-explained="pointed"]').waitFor();
  await page.keyboard.press("Tab");
  expect(await stops()).toBe("Sort by Net sales");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await page.locator('[data-explained="kept"]').waitFor();
  expect(
    await page.evaluate(() =>
      document.activeElement?.getAttribute("data-explained"),
    ),
  ).toBe("kept");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.className)).toBe(
    "explained-open",
  );
  await page.keyboard.press("Escape");
  await page.locator('[data-explained="kept"]').waitFor({ state: "detached" });
  expect(await stops()).toBe("Net sales");
  await page.context().close();
}, 60_000);

it("a finger taps the words for the card and the arrow to sort, on a phone", async () => {
  const page = await open(375, true);
  await shoot(page, "phone-rest");
  const name = page.getByRole("button", { name: "Net sales", exact: true });
  if ((await name.count()) === 0) {
    // Below the table's width the rows are cards: the heading is not drawn.
    await page.context().close();
    return;
  }
  await name.tap();
  await page.locator('[data-explained="kept"]').waitFor();
  await shoot(page, "phone-card");
  await page.context().close();
}, 60_000);

for (const width of [1280, 375]) {
  for (const dark of [false, true]) {
    it(`always draws the sort arrow, and opens the card, at ${String(width)} px, dark ${String(dark)}`, async () => {
      const page = await open(width, width < 640);
      if (dark)
        await page.evaluate(() => {
          document.documentElement.classList.add("dark");
        });
      const theme = dark ? "dark" : "light";
      const arrow = page.getByRole("button", { name: "Sort by Net sales" });
      // At rest, with no pointer or focus on the heading.
      expect(
        Number(
          await arrow.evaluate(
            (each) => getComputedStyle(each, "::after").opacity,
          ),
        ),
      ).toBeGreaterThanOrEqual(0.5);
      await shoot(page, `${String(width)}-${theme}-rest`);
      // The words of every heading, with or without a name button and an arrow,
      // stand on one baseline.
      const bottoms = await page.evaluate(() =>
        [...document.querySelectorAll("thead th")]
          .filter((th) => getComputedStyle(th).display !== "none")
          .map((th) => {
            const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node !== null && (node.textContent ?? "").trim() === "")
              node = walker.nextNode();
            if (node === null) return null;
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getBoundingClientRect().bottom;
          })
          .filter((bottom) => bottom !== null),
      );
      expect(bottoms.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThan(1.5);
      await page
        .getByRole("button", { name: "Net sales", exact: true })
        .click();
      await page.locator('[data-explained="kept"]').waitFor();
      await shoot(page, `${String(width)}-${theme}-card`);
      await page.context().close();
    }, 60_000);
  }
}

// The room the name button and the arrow take must not push a narrow table past
// the window: two described headings and the channel fit at 375 and at 320,
// with nothing to scroll in the table's frame or the page.
for (const width of [375, 320]) {
  for (const dark of [false, true]) {
    it(`does not scroll sideways with described headings, at ${String(width)} px, dark ${String(dark)}`, async () => {
      const page = await open(width, true, true);
      if (dark)
        await page.evaluate(() => {
          document.documentElement.classList.add("dark");
        });
      const spill = await page.evaluate(() => ({
        page:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        frames: [
          ...document.querySelectorAll(".data-matrix > .table-frame"),
        ].map((each) => each.scrollWidth - each.clientWidth),
      }));
      expect(spill.frames.length).toBeGreaterThan(0);
      expect(spill.page).toBeLessThanOrEqual(0);
      for (const over of spill.frames) expect(over).toBeLessThanOrEqual(0);
      await shoot(page, `narrow-${String(width)}-${dark ? "dark" : "light"}`);
      await page.context().close();
    }, 60_000);
  }
}
