// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../../shell/test-palettes";
import { startTestVite } from "../../../test-vite-server";

// A street map on a phone, drawn by MapLibre: where it opens and what a finger
// scrolls are the browser's to say.
const path = "/map-phone-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/map/phone.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "map-phone-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(path, html).then((text) => {
          response.end(text);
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

async function open(query = "", width = 390, height = 844) {
  if (browser === undefined || vite === undefined) throw new Error("No start");
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: width < 1024,
    isMobile: width < 1024,
  });
  await page.goto(`${vite.origin}${path}${query}`);
  await page
    .locator("[data-custom-settled=passed]")
    .waitFor({ state: "attached" });
  return page;
}

/** Drags one finger straight up (or down) from the middle of an element. */
async function swipe(page: Page, on: string, up: number) {
  const box = await page.locator(on).first().boundingBox();
  if (box === null) throw new Error(`No ${on}`);
  const x = box.x + box.width / 2;
  const y = box.y + 20;
  const touch = await page.context().newCDPSession(page);
  const send = (
    type: "touchStart" | "touchMove" | "touchEnd",
    touchPoints: { x: number; y: number }[],
  ) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
  await send("touchStart", [{ x, y }]);
  for (let step = 1; step <= 10; step += 1) {
    await send("touchMove", [{ x, y: y - (up * step) / 10 }]);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(120);
  await send("touchEnd", []);
  await page.waitForTimeout(400);
}

/** Raises the list from its search, where a phone opens it, and opens its first place. */
async function openFirstCard(page: Page) {
  await page.getByRole("button", { name: "Show the list" }).tap();
  await page.waitForTimeout(400);
  await page.locator(".city-card").first().tap();
}

it("opens on the whole city on a phone, with the list lowered to its search", async () => {
  const page = await open();
  expect(await page.locator(".city-count").textContent()).toBe("90 in view");
  const { map, panel } = await page.evaluate(() => ({
    map: document.querySelector(".city")?.getBoundingClientRect().height ?? 0,
    panel:
      document.querySelector(".city-panel")?.getBoundingClientRect().height ??
      0,
  }));
  expect(panel).toBeLessThan(map / 5);
  await page.close();
});

it("raises an open place to the block's height before the place scrolls", async () => {
  const page = await open();
  await openFirstCard(page);
  await page.waitForTimeout(400);
  const panel = () =>
    page.evaluate(() => {
      const sheet = document.querySelector(".city-panel");
      const map = document.querySelector(".city");
      return {
        top: Math.round(
          (sheet?.getBoundingClientRect().top ?? 0) -
            (map?.getBoundingClientRect().top ?? 0),
        ),
        scrolled: sheet?.querySelector(".city-scroll")?.scrollTop ?? 0,
      };
    });
  expect((await panel()).top).toBeGreaterThan(200);
  await swipe(page, ".city-page", 250);
  expect(await panel()).toEqual({ top: 13, scrolled: 0 });
  await swipe(page, ".city-page [data-block]", 200);
  const lower = await panel();
  expect(lower.top).toBe(13);
  expect(lower.scrolled).toBeGreaterThan(50);
  await page.close();
});

it("brings the sheet to rest when a second finger lands or what it touches leaves, and leaves it alone under a chart opened large", async () => {
  const page = await open();
  await openFirstCard(page);
  await page.waitForTimeout(400);
  const height = () =>
    page.evaluate(
      () =>
        document.querySelector(".city-panel")?.getBoundingClientRect().height,
    );
  const half = await height();
  const box = await page.locator(".city-page").boundingBox();
  if (box === null) throw new Error("No page");
  const at = (y: number) => ({ x: box.x + 60, y: box.y + y });
  const touch = await page.context().newCDPSession(page);
  const send = (
    type: "touchStart" | "touchMove" | "touchEnd",
    touchPoints: { x: number; y: number }[],
  ) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
  await send("touchStart", [at(40)]);
  await send("touchMove", [at(20)]);
  await send("touchMove", [at(0)]);
  await page.waitForTimeout(120);
  await send("touchMove", [at(0)]);
  await send("touchStart", [at(0), { ...at(60), x: box.x + 200 }]);
  await send("touchEnd", []);
  await page.waitForTimeout(400);
  expect(await page.locator(".city[data-dragging]").count()).toBe(0);
  expect(await height()).toBe(half);

  // What is under the finger leaves, as a loading line does for a place's page.
  await page.evaluate(() => {
    const loading = document.createElement("p");
    loading.id = "loading";
    loading.style.height = "80px";
    document.querySelector(".city-page")?.prepend(loading);
  });
  const line = await page.locator("#loading").boundingBox();
  if (line === null) throw new Error("No line");
  const on = (y: number) => ({ x: line.x + 60, y: line.y + y });
  const scrolled = await page.evaluate(() => scrollY);
  await send("touchStart", [on(60)]);
  await send("touchMove", [on(40)]);
  await page.evaluate(() => document.querySelector("#loading")?.remove());
  await send("touchMove", [on(20)]);
  expect(await page.locator(".city[data-dragging]").count()).toBe(1);
  await page.waitForTimeout(120);
  await send("touchEnd", []);
  await page.waitForTimeout(400);
  expect(await page.locator(".city[data-dragging]").count()).toBe(0);
  expect(await height()).toBe(half);
  expect(await page.evaluate(() => scrollY)).toBe(scrolled);

  await page.getByRole("button", { name: "View large" }).first().tap();
  await swipe(page, "dialog[open]", 250);
  expect(await height()).toBe(half);
  await page.close();
});

const box = (page: Page, on: string) =>
  page
    .locator(on)
    .first()
    .evaluate((each) => {
      const { left, right, top, bottom } = each.getBoundingClientRect();
      return { left, right, top, bottom };
    });

it.each([
  [1920, 1080],
  [1280, 800],
  [768, 1024],
  [375, 812],
])(
  "fills a window of %i by %i between the bar and the changes' day, and full screen covers that too",
  async (width, height) => {
    const page = await open("?fill", width, height);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const bar = await box(page, ".fill-bar");
    // The day the changes run to: one slim line at the foot of the window.
    const until = await box(page, "[data-change-until]");
    expect(until.bottom).toBe(height - 4);
    expect(until.bottom - until.top).toBeLessThanOrEqual(24);
    const filled = {
      left: bar.left,
      right: width,
      top: bar.bottom,
      bottom: until.top - 4,
    };
    expect(await box(page, ".city")).toEqual(filled);
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll(".fill-page, html")].map((each) => [
          each.scrollHeight - each.clientHeight,
          each.scrollWidth - each.clientWidth,
        ]),
      ),
    ).toEqual([
      [0, 0],
      [0, 0],
    ]);
    // A browser without full screen for a part of a page, as on an iPhone.
    await page.evaluate(() => {
      Reflect.deleteProperty(Element.prototype, "requestFullscreen");
    });
    await page.locator(".city-screen").click();
    expect(await box(page, ".city")).toEqual({
      left: 0,
      right: width,
      top: 0,
      bottom: height,
    });
    await page.keyboard.press("Escape");
    expect(await box(page, ".city")).toEqual(filled);
    await page.close();
  },
  60_000,
);

it.each([
  [375, 553],
  [320, 568],
  [667, 375],
  [740, 360],
  [1024, 600],
])(
  "keeps the map's buttons apart in a low window of %i by %i",
  async (width, height) => {
    const page = await open("?fill", width, height);
    const screen = await box(page, ".city-screen");
    const views = await box(page, ".city-views");
    expect(views.top).toBeGreaterThanOrEqual(screen.bottom);
    expect(views.bottom).toBeLessThan((await box(page, ".city-panel")).top);
    expect(await page.locator(".city-views button").count()).toBe(3);
    await page.close();
  },
);

it("raises an open place to the top of a map that is the page", async () => {
  const page = await open("?fill");
  await openFirstCard(page);
  await page.waitForTimeout(400);
  await swipe(page, ".city-page", 250);
  const map = await box(page, ".city");
  const panel = await box(page, ".city-panel");
  expect(panel.top - map.top).toBe(12);
  // Down to the map's own foot, above the line with the changes' day.
  const until = await box(page, "[data-change-until]");
  expect(panel.bottom).toBe(map.bottom);
  expect(map.bottom).toBe(until.top - 4);
  expect(until.bottom).toBe(844 - 4);
  await page.close();
});
