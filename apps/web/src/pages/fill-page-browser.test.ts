// @vitest-environment node
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type FrameLocator,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// A page with `layout: fill`, laid out by a real browser: jsdom measures
// nothing, so only this says that the app reaches every edge and that it alone
// scrolls.
const path = "/fill-page-test";
const WINDOWS = [
  [1920, 1080],
  [1280, 800],
  [768, 1024],
  [375, 812],
] as const;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/fill-page.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "fill-page-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asked = request.url?.split("?")[0];
        if (asked !== path && asked !== "/report-frame") {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        // The api serves the frame's page empty; the app writes the drawing.
        if (asked === "/report-frame") {
          response.end("<!doctype html><html><body></body></html>");
          return;
        }
        void server.transformIndexHtml(path, html).then((page) => {
          response.end(page);
        }, next);
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

async function open(
  [width, height]: readonly [number, number],
  which = "app",
  before: (page: Page) => Promise<unknown> = () => Promise.resolve(),
): Promise<{ page: Page; app: FrameLocator }> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width, height } });
  await before(page);
  await page.goto(`${vite.origin}${path}?case=${which}`);
  const app = page.frameLocator("[data-block] > iframe").frameLocator("iframe");
  if (which === "needed") await page.locator("[data-choose-filter]").waitFor();
  else if (which === "refused")
    await page.locator("[data-block] > :not(iframe)").first().waitFor();
  else if (which === "gone") await page.locator("[data-empty-state]").waitFor();
  else await app.locator("#list tbody tr").first().waitFor();
  // Letters of another font have another width, and the bar another height.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { page, app };
}

/** Where the app, the bar and the menu stand, and whatever of the page scrolls. */
const layout = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const found = document.querySelector(selector);
      if (found === null) throw new Error(`No ${selector}`);
      const { left, right, top, bottom } = found.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const menu = document.querySelector(".shell-row > .navigation-sidebar");
    return {
      app: box("[data-block] > iframe"),
      bar: box(".fill-bar"),
      top: box(".shell-screen").top,
      menu: menu?.getBoundingClientRect().right ?? 0,
      scrolls: [
        document.documentElement,
        ...document.querySelectorAll(
          "#main, #main *, .shell, .shell-row, .shell-screen",
        ),
      ]
        .filter((each) => {
          const { overflowY } = getComputedStyle(each);
          return (
            each.scrollHeight > each.clientHeight + 1 &&
            (each === document.documentElement ||
              overflowY === "auto" ||
              overflowY === "scroll")
          );
        })
        .map((each) => each.className || each.tagName),
      sideways:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });

it.each(WINDOWS)(
  "fills a window of %i by %i beside the menu, and only the app scrolls",
  async (width, height) => {
    for (const which of ["app", "tabs", "bare", "classed"]) {
      const { page, app } = await open([width, height], which);
      const { app: frame, bar, menu, scrolls, sideways } = await layout(page);
      expect(frame, which).toEqual({
        left: width < 1024 ? 0 : menu,
        right: width,
        top: bar.bottom,
        bottom: height,
      });
      if (width >= 1024) expect(menu).toBeGreaterThan(200);
      expect(scrolls, which).toEqual([]);
      expect(sideways, which).toBe(0);
      // Its list is longer than the window, and scrolls inside.
      expect(
        await app
          .locator("#list")
          .evaluate((each) => [
            each.scrollHeight > each.clientHeight,
            each.scrollWidth - each.clientWidth,
          ]),
      ).toEqual([true, 0]);
      await page.close();
    }
  },
  60_000,
);

it.each(WINDOWS)(
  "keeps the bar slim in a window of %i by %i, with nothing over anything",
  async (width, height) => {
    for (const which of ["app", "tabs", "bare", "entity"]) {
      const { page } = await open([width, height], which);
      const parts = await page.locator(".fill-bar").evaluate((bar) => {
        const boxes = [
          ...bar.querySelectorAll(
            "h1, .hint-button, [data-entity-switcher], .tabs, .views-bar, .page-filters > *, .page-actions > * :is(a, button), .space-add",
          ),
        ]
          .map((each) => ({
            name: each.className || each.tagName,
            box: each.getBoundingClientRect(),
          }))
          .filter(({ box }) => box.width > 1 && box.left < innerWidth);
        return {
          height: bar.getBoundingClientRect().height,
          title: bar.querySelector("h1")?.getBoundingClientRect().height,
          over: boxes.flatMap(({ name, box: a }, at) =>
            boxes
              .slice(at + 1)
              .filter(
                ({ box: b }) =>
                  a.left < b.right - 1 &&
                  b.left < a.right - 1 &&
                  a.top < b.bottom - 1 &&
                  b.top < a.bottom - 1,
              )
              .map((other) => `${name} over ${other.name}`),
          ),
        };
      });
      expect(parts.over, which).toEqual([]);
      expect(parts.title, which).toBeLessThan(40);
      // A line is at most a tap target and the room around it; what a window has no room
      // for beside the title takes one more.
      const lines =
        which === "bare" || (which === "app" && width >= 1920)
          ? 1
          : which === "tabs"
            ? 3
            : 2;
      // An entity's name has the page's own, small, above it.
      const crumb = which === "entity" ? 22 : 0;
      expect(parts.height, which).toBeLessThanOrEqual(52 * lines + 14 + crumb);
      await page.close();
    }
  },
  60_000,
);

it.each(WINDOWS)(
  "gives a panel inside the app its whole height at %i by %i",
  async (width, height) => {
    const { page, app } = await open([width, height]);
    await app.getByRole("button", { name: "Fjord coat, sand" }).first().click();
    const panel = app.getByRole("dialog");
    const box = await panel.boundingBox();
    const { bar, scrolls } = await layout(page);
    expect(box?.y).toBe(bar.bottom);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(height);
    expect(scrolls).toEqual([]);
    // What is longer than the panel scrolls in the panel, and the bar stays.
    await panel.evaluate((each) => {
      each.scrollTop = each.scrollHeight;
    });
    expect((await layout(page)).bar).toEqual(bar);
    await panel.evaluate((each) => {
      each.scrollTop = 0;
    });
    await page.close();
  },
  60_000,
);

it("keeps a long title, its (?) and the buttons apart on a phone", async () => {
  for (const width of [390, 360, 320]) {
    const { page } = await open([width, 700], "long");
    await page.route("**/api/v1/**", (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "Not allowed to export" } }),
      }),
    );
    // A button of words alone shows its icon here, and keeps its name.
    const pdf = page.getByRole("button", { name: "Download PDF" });
    expect(await pdf.locator("svg").isVisible()).toBe(true);
    await pdf.click();
    const before = await pdf.boundingBox();
    await page.locator(".fill-bar [role=alert]").waitFor();
    expect((await pdf.boundingBox())?.width).toBe(before?.width);
    await page.getByRole("button", { name: "Set up alert" }).click();
    const { scrolls, sideways } = await layout(page);
    expect([scrolls, sideways]).toEqual([[], 0]);
    const title = await page.locator("h1").boundingBox();
    expect(title?.width).toBeGreaterThan(150);
    const menu = await page
      .getByRole("group", { name: "Metrics in this page" })
      .boundingBox();
    expect(menu?.x).toBeGreaterThanOrEqual(0);
    expect((menu?.x ?? 0) + (menu?.width ?? 0)).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    // Playwright presses only what nothing else covers.
    await page.getByRole("button", { name: /^About Product/ }).click();
    await page.close();
  }
}, 60_000);

it("breaks a title of one long word before it pushes the (?) away", async () => {
  const { page } = await open([320, 700], "word");
  await page.getByRole("button", { name: /^About Produkt/ }).click();
  expect((await layout(page)).sideways).toBe(0);
  await page.close();
}, 60_000);

it("has nothing to scroll where the app is refused", async () => {
  const { page } = await open([1280, 800], "refused");
  expect(
    await page
      .locator(".fill-page")
      .evaluate((each) => each.scrollHeight - each.clientHeight),
  ).toBe(0);
  await page.close();
}, 60_000);

it("scrolls the page, not the app away, in a window too short for both", async () => {
  for (const size of [
    [320, 256],
    [812, 300],
  ] as const) {
    const { page } = await open(size, "tabs");
    const frame = await page.locator("[data-block] > iframe").boundingBox();
    expect(frame?.height).toBe(320);
    const { scrolls, sideways } = await layout(page);
    expect([scrolls, sideways]).toEqual([["fill-page"], 0]);
    expect(
      await page.locator(".fill-page").evaluate((each) => {
        each.scrollTop = each.scrollHeight;
        const end = document
          .querySelector("[data-block] > iframe")
          ?.getBoundingClientRect().bottom;
        return Math.abs((end ?? 0) - innerHeight);
      }),
    ).toBeLessThan(1);
    await page.close();
  }
}, 60_000);

it("closes an open filter when the reader presses in the app", async () => {
  const { page, app } = await open([1280, 800]);
  await page.locator('.page-filters [data-filter="period"]').click();
  const menu = page.locator(".pop[data-panel]");
  await menu.waitFor();
  await app.locator("#list").click({ position: { x: 900, y: 600 } });
  await menu.waitFor({ state: "detached" });
  // So does the (?) a press has opened.
  const about = page.getByRole("button", { name: "About Products" });
  await about.click();
  await page
    .locator('[aria-label="About Products"][aria-expanded=true]')
    .waitFor();
  await app.locator("#list").click({ position: { x: 900, y: 600 } });
  await page.mouse.move(900, 700);
  await page
    .locator('[aria-label="About Products"][aria-expanded=false]')
    .waitFor();
  await page.close();
}, 60_000);

it("offers nothing to add to a space where no app is drawn", async () => {
  for (const which of ["gone", "needed"]) {
    const { page } = await open([1280, 800], which);
    expect(await page.locator(".space-add").count(), which).toBe(0);
    await page.close();
  }
}, 60_000);

it("follows the window when it changes size", async () => {
  const { page } = await open([1280, 800]);
  for (const [width, height] of [
    [1280, 420],
    [700, 900],
    [1600, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    const { app, scrolls } = await layout(page);
    expect([app.right, app.bottom]).toEqual([width, height]);
    expect(scrolls).toEqual([]);
  }
  await page.close();
}, 60_000);

it("offers the choices of a needed filter in the app's place", async () => {
  for (const size of [
    [1280, 800],
    [375, 500],
  ] as const) {
    const { page } = await open(size, "needed");
    const [bar, choices] = await Promise.all(
      [".fill-bar", "[data-choose-filter]"].map((each) =>
        page.locator(each).boundingBox(),
      ),
    );
    expect(choices?.y).toBeGreaterThanOrEqual(
      (bar?.y ?? 0) + (bar?.height ?? 0),
    );
    expect((choices?.y ?? 0) + (choices?.height ?? 0)).toBeLessThanOrEqual(
      size[1],
    );
    expect(await page.locator("[data-block]").count()).toBe(0);
    const last = page.getByRole("button", { name: "Country 50" });
    await last.scrollIntoViewIfNeeded();
    const end = await last.boundingBox();
    expect((end?.y ?? 0) + (end?.height ?? 0)).toBeLessThanOrEqual(size[1]);
    await page.close();
  }
}, 60_000);

it("opens the subtitle beside the title and the questions in a sheet", async () => {
  const { page } = await open([1280, 800]);
  expect(await page.locator(".page-note").count()).toBe(0);
  await page.getByRole("button", { name: "About Products" }).hover();
  await page
    .locator("[data-hint-text]")
    .getByText("Every product, what it sells")
    .waitFor();
  expect(await page.locator("[data-questions-section]").count()).toBe(0);
  const questions = page.getByRole("link", { name: "Questions, 2" });
  await questions.click();
  const sheet = page.getByRole("dialog", { name: "Questions about Products" });
  // The form opens over the sheet, where it can be typed in.
  await sheet.getByRole("button", { name: "Ask the owner" }).click();
  await page.locator(".pop").getByRole("textbox").first().fill("Why?");
  await page.keyboard.press("Escape");
  await page.locator(".pop").waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await page.locator("[data-questions-button]:focus").waitFor();
  await page.close();
}, 60_000);

// Where the first block starts, under the rows above it: what a page that fills
// the window leaves its block. With MB_SHOTS_DIR set, each page's picture and
// these numbers are kept there, to compare one commit with another.
it("draws the top of each kind of page at every width, light and dark, with nothing sideways", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const dir = process.env["MB_SHOTS_DIR"];
  if (dir) await mkdir(dir, { recursive: true });
  const bands: Record<string, number> = {};
  // A colour scheme moves nothing: dark is drawn only for the pictures.
  const schemes = dir ? (["light", "dark"] as const) : (["light"] as const);
  for (const which of ["box", "head", "app", "tabs", "entity"])
    for (const [width, height] of WINDOWS)
      for (const colorScheme of schemes) {
        const page = await browser.newPage({
          viewport: { width, height },
          colorScheme,
        });
        await page.goto(`${vite.origin}${path}?case=${which}`);
        await page
          .frameLocator("[data-block] > iframe")
          .frameLocator("iframe")
          .locator("#list tbody tr")
          .first()
          .waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const name = `${which}-${String(width)}-${colorScheme}`;
        const { band, sideways } = await page.evaluate(() => ({
          band: Math.round(
            document.querySelector("[data-block]")?.getBoundingClientRect()
              .top ?? -1,
          ),
          sideways:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        }));
        expect(band, name).toBeGreaterThan(0);
        expect(sideways, name).toBe(0);
        bands[name] = band;
        if (dir) await page.screenshot({ path: join(dir, `${name}.png`) });
        await page.close();
      }
  if (dir)
    await writeFile(
      join(dir, "top-bands.json"),
      JSON.stringify(bands, null, 2) + "\n",
    );
}, 240_000);

it("leaves the same block on an ordinary page a box of its own height", async () => {
  const { page } = await open([1280, 800], "box");
  expect(await page.locator(".fill-bar").count()).toBe(0);
  const frame = await page.locator("[data-block] > iframe").boundingBox();
  expect(frame?.height).toBe(820);
  // Its subtitle opens beside the title too, so it takes no line.
  expect(await page.locator(".page-note").count()).toBe(0);
  expect(await page.locator("[data-questions-section]").count()).toBe(1);
  await page.close();
}, 60_000);

it("keeps freshness beside Clear filters and names the dashboard once its title is covered", async () => {
  // Wide enough that Clear filters stands in the bar and not in its menu.
  const { page } = await open([1920, 640], "box&set");
  const bar = page.locator("[data-dashboard-filters]");
  const fresh = await bar.locator("[data-fresh]").boundingBox();
  const clear = await bar
    .getByRole("button", { name: "Clear filters" })
    .boundingBox();
  if (!fresh || !clear) throw new Error("Missing freshness or Clear filters");
  const gap = await bar.evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).columnGap),
  );
  expect(clear.x - fresh.x - fresh.width).toBeCloseTo(gap, 0);
  expect(Math.abs(clear.y - fresh.y)).toBeLessThan(3);

  // Leave the bottom of the heading visible. The banner changes the sticky
  // offset without resizing the strip or moving the scroll position.
  await bar.evaluate((node) => {
    const heading = document.querySelector("[data-dashboard-heading]");
    if (!heading) throw new Error("Missing dashboard heading");
    window.scrollBy(
      0,
      heading.getBoundingClientRect().bottom -
        node.getBoundingClientRect().height -
        16,
    );
  });
  await page.locator("[data-dashboard-filters][data-stuck]").waitFor();
  const title = bar.locator(".filter-bar-title");
  expect(await title.isVisible()).toBe(false);
  await page.evaluate(() => {
    document.documentElement.classList.add("viewing-as");
  });
  await title.waitFor();
  expect(await title.textContent()).toBe("Products");
  await page.evaluate(() => {
    document.documentElement.classList.remove("viewing-as");
  });
  await title.waitFor({ state: "hidden" });
  await page.close();
}, 60_000);

/** The header's answers, as the page read sends them. */
const answered = (fields: string[], record: string[], more = {}) => ({
  result_id: null,
  request_id: "1",
  next_cursor: null,
  total_rows: 1,
  columns: fields.map((name) => ({ name, semantic_type: "text" })),
  result: { fields, records: [record] },
  ...more,
});
const READ = [
  {
    block: "header",
    part: "entity",
    answer: answered(
      ["entity_key", "value_0", "value_1", "value_2"],
      ["fjord-coat", "autumn_winter", "Fjord", "9f2c41d0"],
      { masked_fields: [{ field: "value_2", tag: "pii", mask: "sha256" }] },
    ),
  },
  {
    block: "header",
    part: "figure:shop.net_sales:current",
    answer: answered(["value"], ["48200"]),
  },
  { done: true, queries: 2 },
]
  .map((line) => `${JSON.stringify(line)}\n`)
  .join("");

// Ten more pixels than it takes, for another machine's letters. From 1280 the
// chips say their dates, which leaves the filters' one row the least room.
it.each([
  [WINDOWS[0], 220],
  [WINDOWS[1], 220],
  [[1290, 800], 220],
  [[1300, 800], 220],
  [WINDOWS[2], 245],
  [WINDOWS[3], 310],
] as const)(
  "keeps the top of an entity page with tabs and filters short at %o",
  async ([width, height], most) => {
    const { page } = await open([width, height], "head&views=3", (each) =>
      each.route(/\/read(\?|$)/u, (route) =>
        route.fulfill({ contentType: "application/x-ndjson", body: READ }),
      ),
    );
    const facts = page.locator("[data-page-facts]");
    await facts.getByText("48,200").waitFor();
    expect(await page.locator("[data-page-status]").textContent()).toBe(
      "Autumn Winter",
    );
    expect(await facts.locator("[data-masked-value]").count()).toBe(1);
    const top = await page.locator("#main").evaluate((main) => {
      const from = main.getBoundingClientRect().top;
      const over = (selector: string) => {
        const boxes = [...main.querySelectorAll(selector)]
          .map((each) => ({
            name: each.getAttribute("class") ?? each.tagName,
            box: each.getBoundingClientRect(),
          }))
          .filter(({ box }) => box.width > 1 && box.left < innerWidth);
        return boxes.flatMap(({ name, box: a }, at) =>
          boxes
            .slice(at + 1)
            .filter(
              ({ box: b }) =>
                a.left < b.right - 1 &&
                b.left < a.right - 1 &&
                a.top < b.bottom - 1 &&
                b.top < a.bottom - 1,
            )
            .map((other) => `${name} over ${other.name}`),
        );
      };
      const controls =
        "[data-entity-switcher], .tabs a, .page-filters [data-filter], .views-line";
      const block = main.querySelector("[data-block]");
      return {
        first: (block?.getBoundingClientRect().top ?? Infinity) - from,
        // The (?)'s clear target may reach over words, never over a control.
        drawn: over(
          `.page-crumb, h1, .hint-button svg, .page-status, .page-fact, ${controls}`,
        ),
        pressed: over(`.hint-button, ${controls}`),
      };
    });
    expect(top.first).toBeLessThanOrEqual(most);
    expect([top.drawn, top.pressed]).toEqual([[], []]);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    ).toBe(0);
    await page.close();
  },
  60_000,
);

/** A 4 by 3 picture, as the warehouse holds one. */
const PHOTO =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAK0lEQVR4nA3HMQEAMAwCwciJnMhBxM/MiEBge9vNihMSEbPmjEz8U66opDxPmhJJ0ijQUwAAAABJRU5ErkJggg==";
const picture = (body: object) =>
  `${JSON.stringify({ block: "header", part: "image", ...body })}\n${READ}`;

// The first block's place on the page without a picture, and with one.
it.each([
  [1280, 800, 24],
  [375, 812, 14],
] as const)(
  "holds an entity's picture in one place at %i by %i, whatever is read of it",
  async (width, height, most) => {
    const tops: number[] = [];
    const cases = [
      ["", READ, null],
      [
        "&image",
        picture({
          answer: answered(["entity_key", "value_0"], ["fjord-coat", PHOTO]),
        }),
        "photo",
      ],
      [
        "&image",
        picture({ answer: answered(["entity_key", "value_0"], ["x", ""]) }),
        "initials",
      ],
      [
        "&image",
        picture({
          error: { status: 403, code: "masked_field_denied", message: "No" },
        }),
        "initials",
      ],
    ] as const;
    for (const [asked, body, drawn] of cases) {
      const { promise: held, resolve: land } = Promise.withResolvers<null>();
      const { page } = await open([width, height], `head${asked}`, (each) =>
        each.route(/\/read(\?|$)/u, async (route) => {
          await held;
          await route.fulfill({ contentType: "application/x-ndjson", body });
        }),
      );
      const top = () =>
        page
          .locator("[data-block]")
          .first()
          .evaluate((each) => Math.round(each.getBoundingClientRect().top));
      const place = page.locator("[data-page-picture]");
      const before = drawn === null ? null : await place.boundingBox();
      if (drawn !== null)
        expect(await place.getAttribute("data-page-picture")).toBe("");
      land(null);
      await page.locator("[data-page-facts]").getByText("48,200").waitFor();
      if (drawn !== null) {
        await page.locator(`[data-page-picture="${drawn}"]`).waitFor();
        expect(await place.boundingBox()).toEqual(before);
        expect(await place.textContent()).toBe(drawn === "photo" ? "" : "FC");
        // The name keeps the line it has without a picture.
        const [name, box] = [
          await page.locator("h1").boundingBox(),
          await place.boundingBox(),
        ];
        if (!name || !box) throw new Error("Not drawn");
        if (width === 375)
          expect(name.y).toBeGreaterThanOrEqual(box.y + box.height - 1);
        else expect(name.x).toBeGreaterThan(box.x + box.width);
      }
      tops.push(await top());
      const dir = process.env["MB_SHOTS_DIR"];
      if (dir !== undefined)
        await page.screenshot({
          path: `${dir}/picture-${String(width)}-${String(tops.length)}.png`,
        });
      await page.close();
    }
    const [without = 0, ...withOne] = tops;
    expect(new Set(withOne).size).toBe(1);
    expect((withOne[0] ?? 0) - without).toBeLessThanOrEqual(most);
  },
  90_000,
);

it("leaves a dialog beside the app where it places itself", async () => {
  const { page } = await open([1280, 800]);
  // A confirm step stands next to the frame it asks for (action-confirm.tsx).
  const margins = await page.evaluate(() =>
    [".fill-page", "[data-block]"].map((beside) => {
      const dialog = document.createElement("dialog");
      document.querySelector(beside)?.append(dialog);
      dialog.showModal();
      const { margin } = getComputedStyle(dialog);
      dialog.remove();
      return margin;
    }),
  );
  expect(margins).toEqual(["0px", "0px"]);
  await page.close();
}, 60_000);
