// @vitest-environment node
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// A table's change column heads its values, and a cohort pivot writes its
// month rows as months. Only a real browser lays the heading over its values,
// and says what a pointer finds where a row's link lies over its numbers.
// With MB_SHOTS_DIR set, each width is shot in light and dark; with
// MB_SHOTS_BASE64 too, each picture is printed between markers.
const path = "/table-header-test";
const SHOTS = process.env["MB_SHOTS_DIR"];
const PRINT = process.env["MB_SHOTS_BASE64"] !== undefined;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/table-header.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "table-header-test",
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

describe.each([
  [1920, false],
  [1920, true],
  [375, false],
  [375, true],
] as const)(
  "change headings and month rows at %i px, dark %s",
  (width, dark) => {
    it("sits each change heading over its values and writes months as months", async () => {
      if (!browser || !vite) throw new Error("No browser");
      const page = await browser.newPage({
        viewport: { width, height: width < 640 ? 812 : 1000 },
      });
      try {
        await page.goto(`${vite.origin}${path}`);
        if (dark)
          await page.evaluate(() => {
            document.documentElement.classList.add("dark");
          });
        await page.locator("[data-block=pivot] table").waitFor();
        await page
          .locator("[data-block=table] [data-table-change]")
          .first()
          .waitFor();
        const months = await page
          .locator("[data-block=pivot] tbody th")
          .allTextContents();
        expect(months).toEqual([
          "Jan 2026",
          "Feb 2026",
          "Mar 2026",
          "Apr 2026",
        ]);
        if (width >= 1024) {
          const found = await page
            .locator("[data-block=table] table")
            .evaluate((table) => {
              const heads = [...table.querySelectorAll("thead th")];
              const edge = (element: Element | null | undefined) =>
                element?.getBoundingClientRect().right ?? Number.NaN;
              const changes = heads.flatMap((head, index) =>
                head.textContent.startsWith("vs ")
                  ? [
                      {
                        text: head.textContent,
                        head: edge(head.querySelector("button")),
                        values: [...table.querySelectorAll("tbody tr")].map(
                          (row) =>
                            edge(
                              row.children
                                .item(index)
                                ?.querySelector("[data-table-change]"),
                            ),
                        ),
                      },
                    ]
                  : [],
              );
              return changes;
            });
          expect(found.map(({ text }) => text)).toEqual([
            "vs prior period, to 29 Oct",
            "vs prior period, to 29 Oct",
          ]);
          for (const { head, values } of found)
            for (const value of values)
              expect(Math.abs(value - head)).toBeLessThanOrEqual(2);
        }
        if (SHOTS !== undefined) {
          await mkdir(SHOTS, { recursive: true });
          const name = `table-header-${String(width)}-${dark ? "dark" : "light"}`;
          const file = join(SHOTS, `${name}.png`);
          const picture = await page.screenshot({ fullPage: true });
          await writeFile(file, picture);
          if (PRINT)
            process.stdout.write(
              `\n=====PNG ${name}=====\n${picture.toString("base64")}\n=====END ${name}=====\n`,
            );
        }
      } finally {
        await page.close();
      }
    });
  },
);

it.each([1280, 375])(
  "finds the full number under a pointer in a row that opens a page, at %i px",
  async (width) => {
    if (!browser || !vite) throw new Error("No browser");
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      await page.goto(`${vite.origin}${path}`);
      const row = page.locator("[data-block=table] tbody tr").first();
      const short = row.getByText(/^\u20ac78\.4k$/iu);
      // Playwright refuses to hover what another element covers.
      await short.hover();
      const under = await short.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        return {
          title: hit?.closest("[title]")?.getAttribute("title"),
          page: hit?.closest("a")?.href,
          tab: hit?.closest("a")?.tabIndex,
        };
      });
      const title = row.locator("a.link-card-target");
      expect(under).toEqual({
        title: "\u20ac78,401.00",
        page: await title.evaluate((link: HTMLAnchorElement) => link.href),
        tab: -1,
      });
      // A click on the number still opens the row's page.
      await short.click();
      await title.waitFor({ state: "detached" });
    } finally {
      await page.close();
    }
  },
);
