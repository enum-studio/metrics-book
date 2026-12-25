// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// A page with a statement, drawn by a real browser: jsdom computes no CSS
// counters and measures nothing, so only this says that the numbers have no
// gap and that nothing drawn moves while the page reads.
const path = "/empty-sections-test";
const WINDOWS = [
  [1920, 1080],
  [1280, 800],
  [768, 1024],
  [375, 812],
] as const;
const TODAY = new Date("2026-11-24T12:00:00Z");
const SHOTS = process.env["MB_SHOTS_DIR"];

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/empty-sections.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "empty-sections-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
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

async function open([width, height]: readonly [number, number], asked = "") {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width, height } });
  await page.clock.setFixedTime(TODAY);
  await page.goto(`${vite.origin}${path}${asked}`);
  await page.locator(".block-stack").waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}

/** The numbered titles as they are painted: Chromium's layout snapshot holds the text a counter generates. */
async function numbered(page: Page): Promise<string[]> {
  const titles = new Set(
    await page.locator(".block-stack > section h2").allTextContents(),
  );
  const session = await page.context().newCDPSession(page);
  const { strings, documents } = (await session.send(
    "DOMSnapshot.captureSnapshot",
    { computedStyles: [] },
  )) as {
    strings: string[];
    documents: { layout: { text: number[] } }[];
  };
  const found: string[] = [];
  let mark = "";
  for (const at of documents[0]?.layout.text ?? []) {
    const text = strings[at] ?? "";
    if (/^\d\d$/.test(text)) mark = text;
    else if (mark && titles.has(text)) {
      found.push(`${mark} ${text}`);
      mark = "";
    }
  }
  return found;
}

/** The top and bottom of each section and line the reader sees. */
const places = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [
        ...document.querySelectorAll<HTMLElement>(
          ".block-stack > :not([data-loading])",
        ),
      ]
        .filter((each) => each.checkVisibility({ visibilityProperty: true }))
        .map((each) => {
          const { top, bottom } = each.getBoundingClientRect();
          return [
            each.querySelector("h2")?.textContent ??
              (each.matches("[data-sections-empty]") ? "line" : "head"),
            [top + scrollY, bottom + scrollY],
          ];
        }),
    ),
  );

it.each(WINDOWS)(
  "numbers the sections that have something 01 to 03 at %i by %i, then names the others",
  async (width, height) => {
    const page = await open([width, height]);
    const line = page.locator("[data-sections-empty]");
    await line.waitFor();
    expect(await numbered(page)).toEqual([
      "01 Visits by month",
      "02 Class bookings",
      "03 What we pay",
    ]);
    expect(await line.textContent()).toBe(
      "Nothing in this period: Lane hire, Day passes, Towel rental, Spa treatments, Private events",
    );
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    ).toBe(0);
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      await page.screenshot({
        path: join(SHOTS, `empty-sections-${String(width)}.png`),
        fullPage: true,
      });
    }
    await page.close();
  },
);

it("moves nothing it has drawn while the sections answer in any order", async () => {
  const page = await open([1280, 800], "?answered=");
  let before = await places(page);
  for (const at of [5, 1, 0, 7, 2, 4, 3, 6]) {
    await page.evaluate((table) => {
      (window as unknown as { answerTable: (at: number) => void }).answerTable(
        table,
      );
    }, at);
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    const after = await places(page);
    expect(after, `after table ${String(at)}`).toMatchObject(before);
    before = after;
  }
  expect(Object.keys(before)).toEqual(
    expect.arrayContaining([
      "Visits by month",
      "Class bookings",
      "What we pay",
      "line",
    ]),
  );
  expect(before).not.toHaveProperty("Lane hire");
  await page.close();
});

/** The block titles the reader sees, in page order. */
const titles = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-block-title]")]
      .filter((each) => each.checkVisibility())
      .map((each) => each.textContent),
  );

it("keeps a block's title above what says there is nothing, on screen", async () => {
  const page = await open([1280, 800], "?titled");
  await page.locator("[data-sections-empty]").waitFor();
  expect(await titles(page)).toEqual([
    "Visits by month table",
    "No rows table",
    "No values table",
    "Class bookings table",
    "What we pay table",
  ]);
  await page.close();
});

it("prints no title over a drawing that gives nothing, and no section for one", async () => {
  const page = await open([1280, 800], "?titled&pdf");
  await page.getByText("Pool entry").waitFor();
  expect(await titles(page)).toEqual([
    "Visits by month table",
    "Class bookings table",
    "What we pay table",
  ]);
  // The two that give nothing take no room of their own.
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-block=table]")]
        .slice(1, 3)
        .map((each) => each.getBoundingClientRect().height),
    ),
  ).toEqual([0, 0]);
  // A title alone fills no section.
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".block-stack > section h2")]
        .filter((each) => each.checkVisibility())
        .map((each) => each.textContent),
    ),
  ).toEqual([
    // The statement's own heading, then the sections that have something.
    "harbour-baths",
    "Visits by month",
    "Class bookings",
    "What we pay",
  ]);
  await page.close();
});
