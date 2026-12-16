// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { coreLook, corePalettes } from "../../../shell/test-palettes";
import { startTestVite } from "../../../test-vite-server";

// The street map under a moving mouse, drawn by MapLibre in a real browser:
// which point it finds under the pointer follows from what it has drawn, so a
// stand-in map would show nothing. A marker once pushed itself off the map as
// it lit up, and blinked for as long as the mouse moved over it.
const path = "/city-hover-test";
/** Where the fixture puts Harbour in a window of this size, in px. */
const WINDOW = { width: 1280, height: 800 };
const HARBOUR = { x: 838, y: 332 };
type Point = readonly [number, number];

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
let page: Page;
beforeAll(async () => {
  const palette = corePalettes()["harbor"];
  if (palette === undefined) throw new Error("No harbor palette");
  const html = `<!doctype html><html lang="en"><head><style>${palette}\n${coreLook()}\nbody{margin:0}</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/map/city-hover.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "city-hover-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== path) {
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
  page = await browser.newPage({ viewport: WINDOW });
  await page.goto(`${vite.origin}${path}`);
  await page
    .locator("[data-custom-settled=passed]")
    .waitFor({ state: "attached" });
  await page.evaluate(() => {
    const list = document.querySelector("[data-map-list]");
    if (list === null) throw new Error("No list");
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const hot =
        list.querySelector("[data-hot] .city-card-name")?.textContent ?? "none";
      if (seen.at(-1) !== hot) seen.push(hot);
    }).observe(list, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-hot"],
    });
  });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

const at = ([right, down]: Point) =>
  [HARBOUR.x + right, HARBOUR.y + down] as const;
const rest = async () => {
  // Open water, where nothing is lit.
  await page.mouse.move(...at([-200, 200]));
  await page.waitForTimeout(400);
};
const lit = () => page.locator("[data-hot]").count();

/** Each point that lit up, and "none" as it went out, while the mouse moved. */
async function hovered(...[start, ...onward]: readonly Point[]) {
  if (start === undefined) throw new Error("No path");
  await rest();
  await page.mouse.move(...at(start));
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    (window as unknown as { seen: string[] }).seen.length = 0;
  });
  let [x, y] = start;
  for (const [right, down] of onward) {
    const steps = Math.ceil(Math.hypot(right - x, down - y) / 2);
    for (let step = 1; step <= steps; step += 1) {
      const part = step / steps;
      await page.mouse.move(
        ...at([x + (right - x) * part, y + (down - y) * part]),
      );
      // The map fades what it adds and removes over 150 ms.
      await page.waitForTimeout(16);
    }
    [x, y] = [right, down];
  }
  await page.waitForTimeout(400);
  return page.evaluate(() => [
    ...(window as unknown as { seen: string[] }).seen,
  ]);
}

it.each<[string, readonly Point[], string[]]>([
  [
    "a marker with its number",
    [
      [-60, -17],
      [130, -17],
    ],
    ["Harbour", "none"],
  ],
  [
    "a marker's lower edge",
    [
      [-60, -5],
      [60, -5],
    ],
    ["Harbour", "none"],
  ],
  [
    "a dot, and the number that rises over it",
    [
      [-146, 150],
      [-146, 120],
      [-136, 106],
      [-146, 150],
    ],
    ["Gardens", "none"],
  ],
  [
    "two markers side by side",
    [
      [232, -80],
      [232, -138],
      [310, -138],
      [310, -80],
    ],
    ["Lighthouse", "Fort", "none"],
  ],
])(
  "lights %s once and puts it out once",
  async (_, steps, expected) => {
    expect(await hovered(...steps)).toEqual(expected);
  },
  30_000,
);

it("puts a lit marker's name where it covers no neighbour", async () => {
  const [x, y] = at([310 - 45, -150]);
  const fort = () =>
    page.screenshot({ clip: { x, y, width: 110, height: 34 } });
  await rest();
  const before = await fort();
  await page.mouse.move(...at([230, -138]), { steps: 10 });
  await page.waitForTimeout(400);
  expect(await lit()).toBe(1);
  expect(before.equals(await fort())).toBe(true);
}, 30_000);

it("puts a marker out when a zoom moves it from under a resting mouse", async () => {
  expect(await hovered([-60, -17], [0, -22])).toEqual(["Harbour"]);
  for (let turn = 0; turn < 8; turn += 1) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(40);
  }
  await expect.poll(lit, { timeout: 5_000 }).toBe(0);
}, 30_000);

it("keeps the map when the view changes while a marker is lit", async () => {
  await page.locator("[data-point]").first().hover();
  expect(await lit()).toBe(1);
  for (const view of ["Clusters", "Heatmap", "Points"]) {
    await page.getByRole("button", { name: view }).press("Enter");
    await page.waitForTimeout(400);
    expect(await page.locator("[data-map]").count(), view).toBe(1);
  }
}, 30_000);
