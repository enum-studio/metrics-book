// @vitest-environment node
import {
  chromium,
  type Browser,
  type FrameLocator,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { coreLook, corePalettes } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// A page with `layout: app`, laid out by a real browser: jsdom measures
// nothing, so only this says that the app reaches every edge and that it alone
// scrolls.
const path = "/app-page-test";
const WINDOWS = [
  [1920, 1080],
  [1280, 800],
  [768, 1024],
  [375, 812],
] as const;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const palette = corePalettes()["harbor"];
  if (palette === undefined) throw new Error("No harbor palette");
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${palette}\n${coreLook()}</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/app-page.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "app-page-test",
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
): Promise<{ page: Page; app: FrameLocator }> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`${vite.origin}${path}?case=${which}`);
  const app = page.frameLocator("[data-block] > iframe").frameLocator("iframe");
  if (which !== "needed") await app.locator("#list tbody tr").first().waitFor();
  else await page.locator("[data-choose-filter]").waitFor();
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
      bar: box(".app-bar"),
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
    for (const which of ["app", "tabs", "bare"]) {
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
    for (const which of ["app", "tabs", "bare"]) {
      const { page } = await open([width, height], which);
      const parts = await page.locator(".app-bar").evaluate((bar) => {
        const boxes = [
          ...bar.querySelectorAll(
            "h1, .tabs, .views-bar, .page-filters > *, .page-actions button",
          ),
        ]
          .map((each) => each.getBoundingClientRect())
          .filter((each) => each.width > 1 && each.left < innerWidth);
        return {
          height: bar.getBoundingClientRect().height,
          over: boxes.some((a, at) =>
            boxes
              .slice(at + 1)
              .some(
                (b) =>
                  a.left < b.right - 1 &&
                  b.left < a.right - 1 &&
                  a.top < b.bottom - 1 &&
                  b.top < a.bottom - 1,
              ),
          ),
        };
      });
      expect(parts.over, which).toBe(false);
      // A line is at most a tap target and the room around it; what a window has no room
      // for beside the title takes one more.
      const lines =
        which === "bare" ? 1 : which === "app" ? (width >= 1920 ? 1 : 2) : 3;
      expect(parts.height, which).toBeLessThanOrEqual(52 * lines + 14);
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
      [".app-bar", "[data-choose-filter]"].map((each) =>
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
  await page.getByRole("button", { name: "Questions, 2" }).click();
  const sheet = page.getByRole("dialog", { name: "Questions about Products" });
  await sheet.getByRole("button", { name: "Ask the owner" }).waitFor();
  await page.close();
}, 60_000);

it("leaves the same block on an ordinary page a box of its own height", async () => {
  const { page } = await open([1280, 800], "box");
  expect(await page.locator(".app-bar").count()).toBe(0);
  const frame = await page.locator("[data-block] > iframe").boundingBox();
  expect(frame?.height).toBe(820);
  expect(await page.locator(".page-note").count()).toBe(1);
  expect(await page.locator("[data-questions-section]").count()).toBe(1);
  await page.close();
}, 60_000);
