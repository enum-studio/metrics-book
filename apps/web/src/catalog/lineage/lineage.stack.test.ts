// @vitest-environment node
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import {
  chromium,
  expect as playwrightExpect,
  type Browser,
} from "@playwright/test";
import { it } from "vitest";
import { startStack } from "../../../scripts/check-ui-stack";
import { seedLineageGraph } from "../../../../api/test/catalog-fixture";

// Waits get the page's own 60 s, not Playwright's 5 s default: after drawing
// 80 cards the page's main thread is busy for about 3 s on a quiet machine,
// so one read of the viewport alone can outlast 5 s on a busy one.
const expect = playwrightExpect.configure({ timeout: 60_000 });

it("renders fresh lineage, counts its reads and keeps the canvas corners visible", async () => {
  if (process.env.DATABASE_URL !== undefined)
    throw new Error(
      "Unset DATABASE_URL before starting the throwaway lineage stack",
    );
  const web = fileURLToPath(new URL("../../../", import.meta.url));
  const stale = new URL("../../../dist/lineage-stale-marker", import.meta.url);
  await mkdir(new URL("../../../dist/", import.meta.url), { recursive: true });
  await writeFile(stale, "stale lineage bundle");
  execFileSync("pnpm", ["build"], {
    cwd: web,
    stdio: "pipe",
    env: { ...process.env, NODE_ENV: "production" },
  });
  expect(existsSync(stale)).toBe(false);
  const stack = await startStack(
    fileURLToPath(new URL("../../../dist", import.meta.url)),
  );
  let browser: Browser | undefined;
  let many: Awaited<ReturnType<typeof seedLineageGraph>> | undefined;
  let comparison: Awaited<ReturnType<typeof seedLineageGraph>> | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    const reads: string[] = [];
    // A docked preview reads its node's columns from the same route, one step
    // up and with no down_depth; those are counted apart from the page's own.
    const previewReads: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith("/api/v1/lineage/")) return;
      (url.searchParams.has("down_depth") ? reads : previewReads).push(
        request.url(),
      );
    });
    const root = "dbt_model:stg_orders_base__sample_ecommerce_order_lines";
    await page.goto(`/catalog/lineage/${root}`);
    const views = page.getByRole("navigation", { name: "Model views" });
    await expect(views.getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await views.getByRole("link", { name: "Lineage" }).click();
    const cards = page.locator(".lineage-card");
    await cards.first().waitFor();
    // The overview reads the model alone, then its neighbours; Lineage reads
    // its graph once, whether pointing at the tab started it or the click did.
    // A docked preview's column reads are counted apart, in previewReads.
    expect(reads.map((read) => new URL(read).search)).toEqual([
      expect.stringContaining("up_depth=0&down_depth=0"),
      expect.stringContaining("up_depth=1&down_depth=1"),
      expect.stringContaining("up_depth=1&down_depth=1"),
    ]);
    expect(previewReads).toEqual([]);
    const pane = page.locator(".lineage-pane");
    const cornersInView = async () => {
      const box = await pane.boundingBox();
      if (box === null) throw new Error("No visible canvas");
      for (const selector of [".lineage-zoom", ".react-flow__attribution"]) {
        const corner = await page.locator(selector).boundingBox();
        if (corner === null) throw new Error(`Missing ${selector}`);
        expect(corner.x).toBeGreaterThanOrEqual(box.x);
        expect(corner.y).toBeGreaterThanOrEqual(box.y);
        expect(corner.x + corner.width).toBeLessThanOrEqual(box.x + box.width);
        expect(corner.y + corner.height).toBeLessThanOrEqual(
          box.y + box.height,
        );
      }
    };
    expect(
      await pane.evaluate((outer) => outer.clientHeight),
    ).toBeGreaterThanOrEqual(400);
    await page.setViewportSize({ width: 375, height: 812 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(375);
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await cards.count()).toBeGreaterThan(1);
    const clearOfRoot = async () => {
      const rootBox = await page.locator(".lineage-root").first().boundingBox();
      const panel = await page.locator(".lineage-controls").boundingBox();
      if (rootBox === null || panel === null)
        throw new Error("Root and controls must be visible");
      expect(
        panel.x + panel.width <= rootBox.x ||
          rootBox.x + rootBox.width <= panel.x ||
          panel.y + panel.height <= rootBox.y ||
          rootBox.y + rootBox.height <= panel.y,
      ).toBe(true);
    };
    const rootInView = () =>
      page
        .locator(".lineage-root")
        .first()
        .evaluate((root) => {
          const rootBox = root.getBoundingClientRect(),
            outer = root.closest(".lineage-pane");
          if (outer === null) throw new Error("No graph pane");
          const box = outer.getBoundingClientRect();
          return (
            rootBox.left >= box.left &&
            rootBox.right <= box.right &&
            rootBox.top >= box.top &&
            rootBox.bottom <= box.bottom
          );
        });
    await clearOfRoot();
    expect(await page.locator(".lineage-root").textContent()).toContain(
      "Orders base: sample ecommerce order lines",
    );
    expect(
      await page.locator(".lineage-root .lineage-caption").textContent(),
    ).toBe("dbt · view");
    // A click on a card traces its path and docks its preview; Escape closes
    // it and focus returns to the card.
    await cards.first().locator(".lineage-caption").click();
    await page.locator(".react-flow__node.lineage-lit").first().waitFor();
    await page.locator(".lineage-preview").waitFor();
    await expect.poll(() => previewReads.length).toBe(1);
    expect(new URL(previewReads[0] ?? "").searchParams.get("level")).toBe(
      "column",
    );
    await page.keyboard.press("Escape");
    await page.locator(".lineage-preview").waitFor({ state: "detached" });
    // A right click opens the card's menu; Escape closes it. The card still
    // moves for a moment after the preview closes. Playwright retries a click
    // on a moving card, and a retried click scrolls every box around the card
    // to a forced alignment, React Flow's own box included, even when the card
    // is in view. React Flow undoes that scroll on its next frame, which moves
    // the card under the menu just opened and closes it. Wait until the card
    // is still, so the click scrolls nothing.
    await cards.first().scrollIntoViewIfNeeded();
    await cards.first().click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem").last()).toHaveText("Copy name");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    // A real click on a line's label opens the step and keeps it open: the
    // click must not also reach the line, which would toggle it shut.
    await pane.scrollIntoViewIfNeeded();
    // A label over its line, not under a card.
    const free = await page.evaluate(() =>
      [...document.querySelectorAll(".lineage-edge-label")].findIndex(
        (label) => {
          const box = label.getBoundingClientRect();
          const under = document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          );
          return (
            under !== null &&
            (under === label || under.closest(".react-flow__edge") !== null)
          );
        },
      ),
    );
    expect(free).toBeGreaterThanOrEqual(0);
    const stepLabel = page.locator(".lineage-edge-label").nth(free);
    const labelBox = await stepLabel.boundingBox();
    if (labelBox === null) throw new Error("No step label");
    const labelX = labelBox.x + labelBox.width / 2,
      labelY = labelBox.y + labelBox.height / 2;
    // Hovering the line shows its label, which then takes the click.
    await page.mouse.move(labelX, labelY, { steps: 4 });
    await expect
      .poll(() =>
        page.evaluate(
          ({ x, y }) =>
            document
              .elementFromPoint(x, y)
              ?.classList.contains("lineage-edge-label") ?? false,
          { x: labelX, y: labelY },
        ),
      )
      .toBe(true);
    await page.mouse.click(labelX, labelY);
    const step = page.getByRole("dialog", { name: "Step" });
    await step.getByText(/^Reads \d+ columns?$/).waitFor();
    await page.keyboard.press("Escape");
    await step.waitFor({ state: "detached" });
    await page.getByLabel("Upstream steps", { exact: true }).selectOption("0");
    await page
      .getByLabel("Downstream steps", { exact: true })
      .selectOption("0");
    await page.waitForURL(
      (url) =>
        url.searchParams.get("up") === "0" &&
        url.searchParams.get("down") === "0",
    );
    await page.waitForFunction(
      () => document.querySelectorAll(".lineage-card").length === 1,
    );
    await page.getByLabel("Show", { exact: true }).selectOption("columns");
    await page.waitForURL((url) => url.searchParams.get("level") === "columns");
    const quantity = page.locator(".lineage-root").filter({
      has: page.getByRole("link", { name: "Quantity", exact: true }),
    });
    await expect(quantity.locator(".lineage-owner")).toHaveText(
      "Orders base: sample ecommerce order lines",
    );
    await expect(
      quantity.getByRole("link", { name: "Quantity" }),
    ).toHaveAttribute(
      "href",
      /dbt_column(?:%3A|:)stg_orders_base__sample_ecommerce_order_lines\.quantity/,
    );
    expect(await page.locator(".lineage-root").count()).toBeGreaterThan(1);
    await page.getByLabel("Show", { exact: true }).selectOption("models");
    await page.getByLabel("Upstream steps", { exact: true }).selectOption("1");
    await page.waitForFunction(
      () => document.querySelectorAll(".lineage-card").length > 1,
    );
    // A card's name previews; its preview's View full page navigates.
    const link = page.locator(".lineage-card:not(.lineage-root) a").first();
    const href = await link.getAttribute("href");
    await link.click();
    await page
      .locator(".lineage-preview")
      .getByRole("link", { name: "View full page" })
      .click();
    await page.waitForURL(
      (url) => url.pathname === new URL(href ?? "", stack.baseURL).pathname,
    );
    expect(page.url()).not.toContain(root);
    await page.goto(
      "/catalog/lineage/dbt_model:fct_orders_base__order_lines?view=lineage&up=1&down=1&metrics=true",
    );
    await page
      .locator(
        'a[href="/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat"]',
      )
      .last()
      .waitFor();
    const metric = page.locator(
      '.lineage-card a[href="/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat"]',
    );
    await metric.waitFor();
    expect(
      await page.locator(".lineage-root .lineage-description").textContent(),
    ).toBe(
      "One row per order line: every item a customer ordered, online and in store, with the amounts the sales and return metrics add up.",
    );
    expect(
      reads.filter((read) => read.includes("fct_orders_base__order_lines")),
    ).toHaveLength(1);
    expect(await metric.textContent()).toBe("Total net sales excl VAT");
    expect(await page.locator(".lineage").textContent()).toContain(
      "is used in",
    );
    await page
      .locator(".lineage")
      .getByRole("link", { name: "Sales", exact: true })
      .first()
      .waitFor();
    await page.goto(
      `/catalog/lineage/dbt_column:stg_orders_base__sample_ecommerce_order_lines.quantity?level=columns&up=1&down=0`,
    );
    const columnEdge = page.locator(
      ".lineage-pass_through .react-flow__edge-path",
    );
    await columnEdge.waitFor({ state: "attached" });
    expect(await columnEdge.getAttribute("d")).toMatch(/^M/);
    await expect
      .poll(() =>
        columnEdge.evaluate((edge) => getComputedStyle(edge).strokeWidth),
      )
      .toBe("1px");
    expect(
      await columnEdge.evaluate((edge) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--mb-chart-axis)";
        document.body.append(probe);
        const matches =
          getComputedStyle(edge).stroke === getComputedStyle(probe).color;
        probe.remove();
        return matches;
      }),
    ).toBe(true);
    expect(await cards.count()).toBe(2);
    await page.goto(
      `/catalog/lineage/${root}?view=lineage&up=5&down=5&metrics=true`,
    );
    await cards.first().waitFor();
    expect(
      reads.filter(
        (read) => new URL(read).searchParams.get("include_metrics") === "true",
      ).length,
      // The overview's "Used by", then the two graphs opened with metrics.
    ).toBe(3);
    many = await seedLineageGraph("ecommerce_sales", 10, 10);
    const beforeMany = reads.length;
    await page.goto(
      `/catalog/lineage/${many.middle}?view=lineage&up=5&down=5&metrics=true`,
    );
    await cards.first().waitFor();
    expect(reads.length - beforeMany).toBe(1);
    expect(await cards.count()).toBe(80);
    // The dots start still on a board this big: each is an animation the
    // page runs every frame, and without a GPU they left it no time for
    // anything else.
    await expect(
      page.getByRole("button", { name: "Still", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(await page.locator(".lineage-beads").count()).toBe(0);
    await page
      .getByRole("status")
      .filter({ hasText: "Only part of the lineage is shown" })
      .waitFor();
    // The first Fit applies: this board is far wider than the pane, so it
    // parks at the readable floor (FIT_FLOOR in canvas.tsx), not React
    // Flow's starting zoom of 1.
    await expect
      .poll(() =>
        page
          .locator(".react-flow__viewport")
          .evaluate(
            (viewport) => new DOMMatrix(getComputedStyle(viewport).transform).a,
          ),
      )
      .toBeCloseTo(0.62, 3);
    expect(await rootInView()).toBe(true);
    await clearOfRoot();
    await cornersInView();
    await page.screenshot({
      path: fileURLToPath(
        new URL(
          "../../../../../.metrics_book/state/lineage-many-1280.png",
          import.meta.url,
        ),
      ),
      fullPage: true,
    });
    await page.setViewportSize({ width: 375, height: 812 });
    await expect.poll(rootInView).toBe(true);
    await clearOfRoot();
    await cornersInView();
    // A drag on the phone pans the board; the zoom bar and the attribution
    // stay inside the pane, and Fit brings the root back.
    const phoneTransform = () =>
      page
        .locator(".react-flow__viewport")
        .evaluate((element) => getComputedStyle(element).transform);
    await pane.scrollIntoViewIfNeeded();
    const empty = await pane.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const bottom = Math.min(box.bottom - 60, window.innerHeight - 20);
      for (let y = Math.max(box.top, 0) + 40; y < bottom; y += 12)
        for (let x = box.left + 40; x < box.right - 40; x += 12)
          if (
            document
              .elementFromPoint(x, y)
              ?.classList.contains("react-flow__pane")
          )
            return { x, y };
      return null;
    });
    if (empty === null) throw new Error("No empty spot on the phone canvas");
    const beforeDrag = await phoneTransform();
    await page.mouse.move(empty.x, empty.y);
    await page.mouse.down();
    await page.mouse.move(empty.x - 60, empty.y - 40, { steps: 6 });
    await page.mouse.up();
    await expect.poll(phoneTransform).not.toBe(beforeDrag);
    await cornersInView();
    await page.getByRole("button", { name: "Fit" }).click();
    await expect.poll(rootInView).toBe(true);
    await page.screenshot({
      path: fileURLToPath(
        new URL(
          "../../../../../.metrics_book/state/lineage-many-375.png",
          import.meta.url,
        ),
      ),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    // The wheel pans the canvas and leaves the page where it is; Ctrl with
    // the wheel zooms at the pointer.
    const viewport = page.locator(".react-flow__viewport");
    const transform = () =>
      viewport.evaluate((element) => getComputedStyle(element).transform);
    const bounds = await pane.boundingBox();
    if (bounds === null) throw new Error("No graph bounds");
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    const beforeWheel = await transform();
    const pageScroll = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, 180);
    await expect.poll(transform).not.toBe(beforeWheel);
    expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
    const scale = () =>
      viewport.evaluate(
        (element) => new DOMMatrix(getComputedStyle(element).transform).a,
      );
    const beforeZoom = await scale();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -100);
    await page.keyboard.up("Control");
    await expect.poll(scale).toBeGreaterThan(beforeZoom);
    expect(await scale()).toBeLessThan(beforeZoom * 1.5);
    await page.getByRole("button", { name: "Fit" }).click();
    await cornersInView();
    await page.goto(
      "/catalog/lineage/metric:ecommerce_sales.total_net_sales_excl_vat?up=5",
    );
    await page.locator(".lineage-root").waitFor();
    expect(await rootInView()).toBe(true);
    await clearOfRoot();
    const beforeHostile = reads.length;
    await page.goto(
      `/catalog/lineage/${root}?view=lineage&compare=${encodeURIComponent("[[hostile\n]]?compare=../finance")}`,
    );
    await page.getByText("No lineage to show", { exact: true }).waitFor();
    expect(reads.length - beforeHostile).toBe(1);
    await page.goto(`/catalog/lineage/${root}?view=lineage`);
    await cards.first().waitFor();
    await page
      .getByLabel("Show path to")
      .fill("raw_table:raw_sample_ecommerce.order_lines");
    await page.getByRole("button", { name: "Show path" }).click();
    await page.waitForURL((url) => url.searchParams.has("compare"));
    await expect(cards).toHaveCount(2);
    await page.goto(
      `/catalog/lineage/${root}?view=lineage&compare=raw_table:raw_sample_ecommerce.order_lines`,
    );
    await cards.first().waitFor();
    expect(await cards.count()).toBe(2);
    comparison = await seedLineageGraph("ecommerce_sales");
    await page.goto(
      `/catalog/lineage/${comparison.node}?view=lineage&compare=${comparison.compare}`,
    );
    await page.getByRole("status").filter({ hasText: "10 steps" }).waitFor();
    expect(await page.locator(".lineage").textContent()).toContain(
      "longer path",
    );
    expect(await page.locator(".lineage").textContent()).toContain(
      "No lineage to show",
    );
    await page.setViewportSize({ width: 375, height: 812 });
    const notice = await page
      .getByRole("status")
      .filter({ hasText: "10 steps" })
      .boundingBox();
    const controls = await page.locator(".lineage-controls").boundingBox();
    if (notice === null || controls === null)
      throw new Error("Comparison controls and notice must be visible");
    expect(notice.y + notice.height).toBeLessThanOrEqual(controls.y);
    await page.getByRole("button", { name: "Clear path" }).click();
    await page.waitForURL((url) => !url.searchParams.has("compare"));
    await cards.first().waitFor();
    await clearOfRoot();
  } finally {
    await many?.remove();
    await comparison?.remove();
    await browser?.close();
    await stack.close();
  }
}, 600_000);
