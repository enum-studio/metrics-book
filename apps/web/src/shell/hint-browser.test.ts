// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

// The (?) with a real keyboard, mouse and finger, beside a title that folds
// its section, in a box that clips what leaves it. With MB_SHOTS_DIR set,
// each width is shot open.
const path = "/hint-test";
const SHOTS = process.env["MB_SHOTS_DIR"];
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<body style="--mb-accent: rgb(0, 90, 200)"><main style="padding:16px"></main><script type="module">
  import "/src/styles.css";
  import "/src/pages/dashboard.css";
  import "/src/space/space.css";
  import "/src/pages/guide.css";
  import "/src/pages/blocks/breakdown/breakdown.css";
  import { createElement as h, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { Hint } from "/src/shell/hint.tsx";
  import { Explained } from "/src/shell/explained.tsx";
  function Section({ title, hinted, children }) {
    const [open, setOpen] = useState(true);
    const heading = h("h2", { className: "mb-section-title dashboard-section-title" },
      h("button", { type: "button", className: "report-section-toggle", "aria-expanded": open,
        onClick: () => setOpen(!open) }, title));
    return h("section", { style: { overflow: "hidden" }, "data-section": title },
      hinted ? h("div", { className: "hinted section-hinted" }, heading,
        h(Hint, { about: title, description: "Counts new customers only." },
          "Counts ", h("a", { href: "#new" }, "new customers"), " only. Each row is one month of first orders, and each column is one month later."))
        : heading,
      open ? children : null);
  }
  createRoot(document.querySelector("main")).render(h("div", null,
    h(Section, { title: "Plain" }, h("p", null, "Short.")),
    h(Section, { title: "Retention", hinted: true }, h("p", null, "Short.")),
    h("button", { type: "button", id: "after" }, "After"),
    h("div", { className: "block-host", style: { marginTop: "48px" } },
      h("button", { type: "button", className: "space-add", "aria-label": "Add" }, "+"),
      h("div", { className: "block-hint" }, h(Hint, { about: "this table" }, "Short.")),
      h("p", null, "A table")),
    h("div", { className: "block-host", style: { marginTop: "48px" } },
      h("button", { type: "button", className: "space-add", "aria-label": "Add tiles" }, "+"),
      h("div", { className: "hinted kpi-hinted" },
        h("h3", { "data-kpi-title": true }, "Net sales, orders and new customers in every country. ".repeat(6)),
        h(Hint, { about: "these tiles" }, "Short."))),
    h("div", { style: { marginTop: "48px", overflow: "hidden" } },
      h("button", { type: "button", id: "sort", onClick: (event) => event.currentTarget.toggleAttribute("data-sorted") },
        h(Explained, { meaning: { name: "Net sales", text: "What customers paid after returns. ".repeat(3) } }, "Sales")),
      h("p", { id: "row" }, "A first row")),
    h("div", { className: "block-host", style: { "--sheet-pad-x": "var(--space-4)" } },
      h("button", { type: "button", className: "space-add", "aria-label": "Add table" }, "+"),
      h("div", { "data-table-toolbar": true, className: "flex flex-wrap items-center gap-3" },
        h("div", { className: "min-w-0 max-w-full" },
          h("fieldset", { className: "mb-segmented flex-wrap", "aria-label": "Segments" },
            ["All orders", "Fulfilled orders", "Partially fulfilled orders", "Unfulfilled orders"].map(label =>
              h("button", { key: label, type: "button" }, label)))),
        h("input", { type: "search", className: "field min-w-0", "aria-label": "Search rows" }),
        h("div", { className: "ml-auto flex items-center gap-2" },
          h("button", { className: "icon-button large-view-button", "aria-label": "View large" }, "↗")))),
    h("div", { className: "block-host", style: { marginTop: "48px", "--sheet-pad-x": "var(--space-4)" } },
      h("button", { type: "button", className: "space-add", "aria-label": "Add empty table" }, "+"),
      h("div", { className: "space-y-3" },
        h("div", { "data-table-toolbar": true },
          h("div", { className: "min-w-0 max-w-full" },
            h("div", { className: "mb-segmented flex-wrap", role: "group", "aria-label": "Show by", "data-table-splits": true },
              ["Shipping country", "Marketing campaign", "Order status"].map(label =>
                h("button", { key: label, type: "button" }, label))))),
        h("p", null, "No rows in this period."))),
    h("div", { className: "mb-segmented", role: "group", "aria-label": "Plain choices", style: { marginTop: "48px" } },
      ["Net sales", "Orders", "Average order value", "New customers", "Returns"].map(label =>
        h("button", { key: label, type: "button" }, label))),
    h("div", { className: "guide-reading" }, h("div", { className: "prose" },
      h("section", null, h("h2", null, "First")),
      h("section", { "data-guide": true }, h("div", { className: "hinted section-hinted" },
        h("h2", null, "Second"), h(Hint, { about: "Second" }, "Short.")), h("p", null, "Text"))))));
</script></body></html>`;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  vite = await startTestVite({
    name: "hint-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== path) {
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

async function open(width: number, touch = false): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const context = await browser.newContext({
    viewport: { width, height: 680 },
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  await page.goto(`${vite.origin}${path}`);
  await parts(page).button.waitFor();
  return page;
}
const parts = (page: Page) => ({
  button: page.getByRole("button", { name: "About Retention" }),
  toggle: page.getByRole("button", { name: "Retention", exact: true }),
  text: page.locator("[data-hint-text]"),
});
async function shoot(page: Page, name: string) {
  if (SHOTS === undefined) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `hint-${name}.png`) });
}

it("works with the keyboard alone: Tab opens it and reaches its link, Escape closes it, and nothing folds", async () => {
  const page = await open(1280);
  const { button, toggle, text } = parts(page);
  const focused = () =>
    page.evaluate(() => document.activeElement?.textContent.trim());
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  expect(await focused()).toBe("Retention");
  await page.keyboard.press("Tab");
  await text.waitFor();
  expect(await button.getAttribute("aria-expanded")).toBe("true");
  await page.keyboard.press("Tab");
  expect(await focused()).toBe("new customers");
  expect(await text.isVisible()).toBe(true);
  await page.keyboard.press("Escape");
  await text.waitFor({ state: "detached" });
  expect(await button.evaluate((it) => it === document.activeElement)).toBe(
    true,
  );
  // Enter opens it again and closes it; the section stays as it was.
  await page.keyboard.press("Enter");
  await text.waitFor();
  await page.keyboard.press("Enter");
  await text.waitFor({ state: "detached" });
  await page.keyboard.press("Tab");
  expect(await focused()).toBe("After");
  expect(await toggle.getAttribute("aria-expanded")).toBe("true");
  await page.context().close();
}, 60_000);

it.each(["Enter", "Escape"])(
  "closes after the mouse again once %s on its link has closed it",
  async (key) => {
    const page = await open(1280);
    const { button, text } = parts(page);
    await button.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press(key);
    await text.waitFor({ state: "detached" });
    await button.hover();
    await text.waitFor();
    await page.mouse.move(900, 600);
    await text.waitFor({ state: "detached" });
    await page.context().close();
  },
  60_000,
);

it("stays open while the keyboard is on its link, wherever the mouse goes", async () => {
  const page = await open(1280);
  const { button, text } = parts(page);
  await button.focus();
  await page.keyboard.press("Escape");
  await text.waitFor({ state: "detached" });
  await button.hover();
  await text.waitFor();
  await page.keyboard.press("Tab");
  await page.mouse.move(900, 600);
  await page.waitForTimeout(800);
  expect(await text.isVisible()).toBe(true);
  await page.context().close();
}, 60_000);

it("stands level with a guide's section title", async () => {
  const page = await open(1280);
  const centre = async (name: string, role: "button" | "heading") => {
    const box = await page.getByRole(role, { name, exact: true }).boundingBox();
    if (box === null) throw new Error("not drawn");
    return box.y + box.height / 2;
  };
  const off =
    (await centre("About Second", "button")) -
    (await centre("Second", "heading"));
  expect(Math.abs(off)).toBeLessThanOrEqual(1);
  await page.context().close();
}, 60_000);

it("opens under the mouse, keeps its text while the mouse is on it, and closes after", async () => {
  const page = await open(1280);
  const { button, text } = parts(page);
  await button.hover();
  await text.waitFor();
  const on = await button.boundingBox();
  const box = await text.boundingBox();
  if (on === null || box === null) throw new Error("not drawn");
  // Under the button, and outside the section that clips its own content.
  expect(box.y).toBeGreaterThanOrEqual(on.y + on.height);
  const inside = await page.evaluate(
    ({ x, y }) =>
      document.elementFromPoint(x, y)?.closest("[data-hint-text]") !== null,
    { x: box.x + box.width / 2, y: box.y + box.height - 4 },
  );
  expect(inside).toBe(true);
  await page.mouse.move(box.x + 20, box.y + 20, { steps: 4 });
  await page.waitForTimeout(400);
  expect(await text.isVisible()).toBe(true);
  await shoot(page, "1280");
  await page.mouse.move(900, 600);
  await text.waitFor({ state: "detached" });
  await page.context().close();
}, 60_000);

it("opens on a tap at 375 px from a full touch target, inside the screen, without folding the section", async () => {
  const page = await open(375, true);
  const { button, toggle, text } = parts(page);
  const target = await button.boundingBox();
  if (target === null) throw new Error("no button");
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBeGreaterThanOrEqual(44);
  // The title's line is no taller than a title's without a (?).
  const height = async (title: string) =>
    (await page.locator(`[data-section="${title}"]`).boundingBox())?.height;
  expect(await height("Retention")).toBe(await height("Plain"));
  // The target does not cover the toggle beside it.
  const beside = await toggle.boundingBox();
  if (beside === null) throw new Error("no toggle");
  expect(beside.x + beside.width).toBeLessThanOrEqual(target.x);
  await page.touchscreen.tap(target.x + 2, target.y + 2);
  await text.waitFor();
  const box = await text.boundingBox();
  if (box === null) throw new Error("not drawn");
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(375);
  expect(await toggle.getAttribute("aria-expanded")).toBe("true");
  await shoot(page, "375");
  await page.touchscreen.tap(target.x + 10, target.y + 10);
  await text.waitFor({ state: "detached" });
  await page.touchscreen.tap(target.x + 10, target.y + 10);
  await text.waitFor();
  await page.touchscreen.tap(180, 640);
  await text.waitFor({ state: "detached" });
  await page.context().close();
}, 60_000);

it.each([
  [1280, false],
  [375, false],
  [375, true],
])(
  "keeps a block's (?) clear of Add to Your space at %i px, touch %s",
  async (width, touch) => {
    const page = await open(width, touch);
    for (const [about, adds] of [
      ["About this table", "Add"],
      ["About these tiles", "Add tiles"],
    ] as const) {
      const box = (name: string) =>
        page.getByRole("button", { name, exact: true }).boundingBox();
      const target = await box(about);
      const add = await box(adds);
      if (target === null || add === null) throw new Error("not drawn");
      // Beside it, or wholly below it.
      expect(
        target.x + target.width <= add.x || add.y + add.height <= target.y,
      ).toBe(true);
    }
    await page.context().close();
  },
  60_000,
);

/** Whether an element scrolls sideways: what it holds is wider than it. */
const sideways = (element: Element) =>
  element.scrollWidth > element.clientWidth;

it("wraps table segments clear of Add to Your space on a phone", async () => {
  const page = await open(375, true);
  const strip = page
    .locator("[data-table-toolbar] > div:has(> fieldset)")
    .first();
  await strip.scrollIntoViewIfNeeded();
  const segments = await strip.boundingBox();
  const add = await page
    .getByRole("button", { name: "Add table" })
    .boundingBox();
  const large = await page
    .getByRole("button", { name: "View large" })
    .boundingBox();
  if (!segments || !add || !large) throw new Error("Missing table controls");
  expect(add.width).toBeGreaterThanOrEqual(44);
  expect(add.height).toBeGreaterThanOrEqual(44);
  expect(segments.y).toBeLessThan(add.y + add.height);
  expect(segments.y + segments.height).toBeGreaterThan(add.y);
  expect(segments.x + segments.width).toBeLessThanOrEqual(add.x);
  // Wrapping View large onto another line uses the same reserved space once.
  expect(large.x + large.width).toBeCloseTo(segments.x + segments.width, 0);
  // Four segments do not fit one line at 375: they wrap, and nothing scrolls.
  const fieldset = strip.locator("fieldset");
  expect(await strip.evaluate(sideways)).toBe(false);
  expect(await fieldset.evaluate(sideways)).toBe(false);
  const last = await page
    .getByRole("button", { name: "Unfulfilled orders" })
    .boundingBox();
  const first = await page
    .getByRole("button", { name: "All orders" })
    .boundingBox();
  if (!last || !first) throw new Error("Missing segments");
  expect(last.y).toBeGreaterThan(first.y);
  expect(last.x + last.width).toBeLessThanOrEqual(add.x);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(375);
  await page.context().close();
}, 60_000);

it("keeps the grouping choices clear of Add when a table has no rows", async () => {
  const page = await open(375, true);
  const strip = page.locator("div:has(> [data-table-splits])");
  await strip.scrollIntoViewIfNeeded();
  const groups = await strip.boundingBox();
  const add = await page
    .getByRole("button", { name: "Add empty table" })
    .boundingBox();
  if (!groups || !add) throw new Error("Missing empty table controls");
  const host = await page
    .locator(".block-host:has([data-table-splits])")
    .boundingBox();
  if (!host) throw new Error("Missing empty table");
  expect(add.y).toBeCloseTo(host.y, 0);
  expect(add.x + add.width).toBeCloseTo(host.x + host.width, 0);
  expect(groups.x + groups.width).toBeLessThan(add.x);
  const status = await page
    .getByRole("button", { name: "Order status" })
    .boundingBox();
  if (!status) throw new Error("Missing split");
  expect(status.x + status.width).toBeLessThan(add.x);
  expect(await strip.evaluate(sideways)).toBe(false);
  expect(await strip.locator("[data-table-splits]").evaluate(sideways)).toBe(
    false,
  );
  await page.context().close();
}, 60_000);

it("wraps a plain segmented control onto a second line on a phone", async () => {
  const page = await open(375, true);
  const plain = page.getByRole("group", { name: "Plain choices" });
  await plain.scrollIntoViewIfNeeded();
  const first = await plain
    .getByRole("button", { name: "Net sales" })
    .boundingBox();
  const last = await plain
    .getByRole("button", { name: "Returns" })
    .boundingBox();
  if (!first || !last) throw new Error("Missing plain choices");
  expect(last.y).toBeGreaterThan(first.y);
  expect(await plain.evaluate(sideways)).toBe(false);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(375);
  await page.context().close();
}, 60_000);

it("says what a heading means, moves nothing, and closes the moment the pointer goes down into the rows", async () => {
  const page = await open(1280);
  const sort = page.locator("#sort");
  const text = page.locator("[data-explained]");
  const places = () =>
    page.evaluate(() =>
      [
        ...document.querySelectorAll(
          "main *:not([data-explained], [data-explained] *)",
        ),
      ].map((each) => JSON.stringify(each.getBoundingClientRect())),
    );
  // A font that arrives late changes every width on the page.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const before = await places();
  const name = sort.locator(".explained-name");
  const look = () =>
    name.evaluate((each) => {
      const { color, textDecorationLine, cursor } = getComputedStyle(each);
      return { color, textDecorationLine, cursor };
    });
  const rest = await look();
  expect(rest.textDecorationLine).toBe("none");
  await sort.hover();
  await text.waitFor();
  await page.waitForTimeout(200);
  expect(await places()).toEqual(before);
  const pointed = await look();
  expect(pointed.color).not.toBe(rest.color);
  expect(pointed).toEqual({ ...rest, color: pointed.color });
  // The row it covers has the pointer, and the text is gone in that move.
  const row = await page.locator("#row").boundingBox();
  const box = await text.boundingBox();
  if (box === null || row === null) throw new Error("nothing is drawn");
  const at = { x: box.x + 10, y: row.y + row.height / 2 };
  expect(at.y > box.y && at.y < box.y + box.height).toBe(true);
  await page.mouse.move(at.x, at.y);
  expect(await text.count()).toBe(0);
  expect(
    await page.locator("#row").evaluate((it) => it.matches(":hover")),
  ).toBe(true);
  await page.context().close();
}, 60_000);

it("says it to the keyboard on focus, and Enter still sorts", async () => {
  const page = await open(1280);
  const sort = page.locator("#sort");
  await page.getByRole("button", { name: "Add tiles" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.locator("[data-explained]").waitFor();
  await page.keyboard.press("Enter");
  expect(await sort.getAttribute("data-sorted")).toBe("");
  await page.context().close();
}, 60_000);

it("says it to a finger that holds the heading, inside a phone's screen, and a tap sorts", async () => {
  const page = await open(375, true);
  const sort = page.locator("#sort");
  await sort.scrollIntoViewIfNeeded();
  const at = await sort.boundingBox();
  if (at === null) throw new Error("no heading");
  const touch = await page.context().newCDPSession(page);
  const points = [{ x: at.x + 8, y: at.y + at.height / 2 }];
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: points,
  });
  const text = page.locator("[data-explained]");
  await text.waitFor();
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  const box = await text.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 375).toBe(true);
  expect(await sort.getAttribute("data-sorted")).toBeNull();
  console.log(
    "COVER",
    JSON.stringify(
      await page.evaluate(() => {
        const b = document.querySelector("#sort")?.getBoundingClientRect();
        const el =
          b && document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        const c = document.querySelector("[data-explained]");
        return {
          top: el?.outerHTML.slice(0, 160),
          card: c ? JSON.stringify(c.getBoundingClientRect()) : null,
          kind: c?.getAttribute("data-explained"),
          btn: JSON.stringify(b),
          active: document.activeElement?.outerHTML.slice(0, 100),
        };
      }),
    ),
  );
  await sort.tap({ timeout: 5000 });
  expect(await sort.getAttribute("data-sorted")).toBe("");
  await page.context().close();
}, 60_000);
