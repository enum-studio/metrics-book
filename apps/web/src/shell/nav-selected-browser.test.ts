// @vitest-environment node
import { readFile } from "node:fs/promises";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { NAV_ROW } from "./tree";

// The current item's own fill (--mb-sidebar-selected, palette.css): one row has it,
// whichever kind of row is the page's.
let browser: Browser;
let css: string;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  css = await readFile(new URL("./navigation.css", import.meta.url), "utf8");
}, 60_000);
afterAll(async () => {
  await browser.close();
});

const FILL = "rgb(242, 140, 40)";
const here = 'aria-current="page"';
const section = `<a class="nav-item" ${here}>Catalog</a>`;
const row = (more = "") => `<a class="${NAV_ROW} ${more}" ${here}>Sales</a>`;

it.each(["soft", "filled"])("fills one row, nav_item: %s", async (style) => {
  const page = await browser.newPage();
  const filled = async (rows: string) => {
    await page.setContent(
      `<!doctype html><html data-nav-item="${style}"><style>${css}
      aside { --mb-sidebar-selected: ${FILL}; --mb-sidebar-selected-ink: #000 }
      </style><aside class="navigation-sidebar"><nav>${rows}</nav></aside>`,
    );
    return await page.evaluate(
      (fill) =>
        [...document.querySelectorAll("a")]
          .filter((each) => getComputedStyle(each).backgroundColor === fill)
          .map((each) => each.textContent),
      FILL,
    );
  };
  expect(await filled(section)).toEqual(["Catalog"]);
  // A page's row in the open sidebar is a tree row and a rail item in one.
  expect(await filled(row("nav-item"))).toEqual(["Sales"]);
  expect(await filled(section + row())).toEqual(["Sales"]);
  await page.close();
});
