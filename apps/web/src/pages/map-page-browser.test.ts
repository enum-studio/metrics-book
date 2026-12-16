// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { coreLook, corePalettes } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// A page that is a street map, laid out by the app's own stylesheets and drawn
// by MapLibre: how much of the window the map has, where it opens and what a
// finger scrolls are all the browser's to say.
const path = "/map-page-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const palette = corePalettes()["harbor"];
  if (palette === undefined) throw new Error("No harbor palette");
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${palette}\n${coreLook()}</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/map/map-page.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "map-page-test",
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

async function open(width: number, height: number, query = "") {
  if (browser === undefined || vite === undefined) throw new Error("No start");
  const phone = width < 640;
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: phone,
    isMobile: phone,
  });
  await page.goto(`${vite.origin}${path}${query}`);
  await page
    .locator("[data-custom-settled=passed]")
    .waitFor({ state: "attached" });
  return page;
}

const layout = (page: Page) =>
  page.evaluate(() => {
    const map = document.querySelector(".city")?.getBoundingClientRect();
    const { scrollHeight, scrollWidth } = document.documentElement;
    return {
      top: map?.top ?? 0,
      right: map?.right,
      bottom: map?.bottom,
      scrolls: scrollHeight > innerHeight || scrollWidth > innerWidth,
    };
  });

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

it.each([
  [1920, 1000, 70],
  [1280, 800, 110],
  [390, 844, 170],
])(
  "fills a window %i px wide under a slim header",
  async (width, height, header) => {
    const page = await open(width, height);
    const { top, ...rest } = await layout(page);
    expect(rest).toEqual({ right: width, bottom: height, scrolls: false });
    expect(top).toBeLessThan(header);
    await page.close();
  },
);

it("stays a block among others on a page that has more than the map", async () => {
  const page = await open(1280, 800, "?below");
  expect(await page.locator(".map-page").count()).toBe(0);
  expect((await layout(page)).scrolls).toBe(true);
  await page.close();
});

it("opens on the whole city on a phone", async () => {
  const page = await open(390, 844);
  expect(await page.locator(".city-count").textContent()).toBe("90 in view");
  await page.close();
});

it("raises an open place to the block's height before the place scrolls", async () => {
  const page = await open(390, 844);
  await page.locator(".city-card").first().tap();
  await page.waitForTimeout(400);
  const panel = () =>
    page.evaluate(() => {
      const sheet = document.querySelector(".city-panel");
      return {
        top: Math.round(sheet?.getBoundingClientRect().top ?? 0),
        scrolled: sheet?.querySelector(".city-scroll")?.scrollTop ?? 0,
      };
    });
  const { top } = await layout(page);
  expect((await panel()).top).toBeGreaterThan(top + 200);
  await swipe(page, ".city-page", 250);
  expect(await panel()).toEqual({ top: top + 12, scrolled: 0 });
  await swipe(page, ".city-page [data-block]", 200);
  const lower = await panel();
  expect(lower.top).toBe(top + 12);
  expect(lower.scrolled).toBeGreaterThan(50);
  await page.close();
});

it("opens the page's questions over the map", async () => {
  const page = await open(1280, 800);
  await page.getByRole("link", { name: "Questions" }).click();
  const sheet = page.getByRole("dialog", { name: "Questions about Store map" });
  await sheet.waitFor();
  await sheet.getByRole("button", { name: "Close" }).click();
  await sheet.waitFor({ state: "detached" });
  await page.close();
});
