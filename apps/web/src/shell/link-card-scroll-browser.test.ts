// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";
import { sampleLook } from "./test-palettes";

// A linked row's click area spans what its frame shows of the row. A frame
// that scrolls down gives part of its width to the scrollbar, and an area as
// wide as the whole frame made the table scroll sideways by that much.
const path = "/link-card-scroll-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}<style>.short .table-frame { max-height: 140px; }</style></head>
<body class="short"><div id="root"></div><script type="module" src="/src/shell/link-card-scroll.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "link-card-scroll-test",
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
  // Headless Chromium hides scrollbars, and with them the room they take.
  browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

it.each([1280, 375])(
  "at %i px a linked table that scrolls down does not scroll sideways, and its rows stay clickable to the edge",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    try {
      await page.goto(`${vite.origin}${path}`);
      const frame = page.locator(".data-matrix > .table-frame");
      await frame.locator("tbody tr").first().waitFor();
      const measure = () =>
        frame.evaluate((element: HTMLElement) => ({
          scrollbar: element.offsetWidth - element.clientWidth,
          sideways: element.scrollWidth - element.clientWidth,
        }));
      expect((await measure()).scrollbar).toBeGreaterThan(0);
      await expect.poll(async () => (await measure()).sideways).toBe(0);
      // A click just inside the frame's visible edge still opens the row.
      const landed = await frame.evaluate((element) => {
        const row = element.querySelector("tbody tr");
        if (row === null) throw new Error("No row");
        const { top, height } = row.getBoundingClientRect();
        const right =
          element.getBoundingClientRect().left + element.clientWidth - 3;
        return document.elementFromPoint(right, top + height / 2)?.closest("a")
          ?.textContent;
      });
      expect(landed).toBe("Brand 1");
      // With room for every row the scrollbar goes, and the area grows back.
      await page.evaluate(() => {
        document.body.classList.remove("short");
      });
      await expect
        .poll(() =>
          frame.evaluate((element: HTMLElement) => {
            const link = element.querySelector("tbody a");
            if (link === null) throw new Error("No link");
            const area = Number.parseFloat(
              getComputedStyle(link, "::after").width,
            );
            return [
              element.offsetWidth - element.clientWidth,
              Math.round(area - element.clientWidth),
            ];
          }),
        )
        .toEqual([0, 0]);
    } finally {
      await page.close();
    }
  },
  60_000,
);
