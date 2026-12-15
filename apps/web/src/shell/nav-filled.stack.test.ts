// @vitest-environment node
// A brand's choices for the rail, in the real shell: nav_item `filled` fills one row,
// the current page's, and rail.items `large` sizes every row and icon alike.
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { brandJson } from "../../../api/test/brand";
import { startTestApi } from "./test-api";
import { NAV_ROW } from "./tree";

let api: Awaited<ReturnType<typeof startTestApi>>;
let browser: Browser;
beforeAll(async () => {
  api = await startTestApi();
  browser = await chromium.launch({ headless: true });
}, 60_000);
afterAll(async () => {
  await browser.close();
  await api.close();
});

const regular = brandJson().components;
/** What a brand changes, and the mark it leaves on the page once drawn. */
const FILLED = {
  components: { ...regular, nav_item: { style: "filled" } },
  mark: '[data-nav-item="filled"]',
};
const LARGE = {
  components: { ...regular, rail: { ...regular.rail, items: "large" } },
  mark: '[data-rail-items="large"]',
};

async function open(
  path: string,
  look: typeof FILLED | typeof LARGE = FILLED,
  collapsed = false,
): Promise<Page> {
  const cookie = await (
    await fetch(`${api.origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles: ["viewer"] }),
    })
  ).text();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    extraHTTPHeaders: { cookie },
  });
  await context.route("**/brand/brand.json", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(brandJson({ components: look.components })),
    }),
  );
  const page = await context.newPage();
  if (collapsed)
    await page.addInitScript(() => {
      localStorage.setItem("mb-nav-collapsed", "1");
    });
  await page.goto(`${api.origin}${path}`);
  await page.waitForSelector(`:root${look.mark} .navigation-sidebar`, {
    state: "attached",
  });
  return page;
}

/** The rail marks the current item once the app has drawn the page; a tree goes after it. */
const CURRENT_ITEM = '.navigation-sidebar .nav-item[aria-current="page"]';

/** The text of each sidebar row drawn on the accent. */
function filled(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.backgroundColor = "var(--mb-accent)";
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const rows = [
      ...document.querySelectorAll(
        ".navigation-sidebar a, .navigation-sidebar button",
      ),
    ].filter((row) => getComputedStyle(row).backgroundColor === accent);
    return rows.map((row) => row.textContent.trim());
  });
}

it("fills the settings page's row, not the account row beside it", async () => {
  const page = await open("/settings/connections");
  await expect.poll(() => filled(page)).toEqual(["My connected apps"]);
  await page.context().close();
});

it("fills a current tree row instead of its section, with its focus and count still seen", async () => {
  const page = await open("/catalog");
  await page.waitForSelector(CURRENT_ITEM);
  // A tree under the current rail item, its rows as tree.tsx draws them.
  await page.evaluate(
    ([row, current]) => {
      const item = document.querySelector(current);
      const tree = document.createElement("div");
      for (const [label, here] of [
        ["Net sales", false],
        ["Gross margin", true],
      ] as const) {
        const link = document.createElement("a");
        link.className = `${row} outline-none focus-visible:ring-2 focus-visible:ring-accent`;
        link.href = "#";
        link.textContent = label;
        if (here) {
          link.setAttribute("aria-current", "page");
          const badge = document.createElement("span");
          badge.className = "badge";
          badge.textContent = "3";
          link.append(badge);
        }
        tree.append(link);
      }
      item?.parentElement?.after(tree);
    },
    [NAV_ROW, CURRENT_ITEM] as const,
  );
  await expect.poll(() => filled(page)).toEqual(["Gross margin3"]);

  // From the row above with Tab, so the focus is a keyboard's (:focus-visible).
  await page.locator(".nav-row", { hasText: "Net sales" }).focus();
  await page.keyboard.press("Tab");
  const current = page.locator('.nav-row[aria-current="page"]');
  await expect
    .poll(() => current.evaluate((row) => row.matches(":focus-visible")))
    .toBe(true);
  const look = await current.evaluate((row) => ({
    outline: getComputedStyle(row).outlineStyle,
    offset: getComputedStyle(row).outlineOffset,
    row: getComputedStyle(row).backgroundColor,
    badge: getComputedStyle(row.querySelector(".badge") ?? row).backgroundColor,
  }));
  // The kit's focus ring, standing off the fill.
  expect(look.outline).toBe("solid");
  expect(look.offset).toBe("2px");
  // The count turns over instead of vanishing into the fill.
  expect(look.badge).not.toBe(look.row);
  await page.context().close();
});

it("shows the focus ring on a filled row whose folder item takes the focus", async () => {
  // Any page whose rail item is current works: the tree is placed after it.
  const page = await open("/catalog/datasets");
  await page.waitForSelector(CURRENT_ITEM);
  // A folder tree as sidebar-folders.tsx draws one: the item takes focus, its link is the row.
  await page.evaluate(
    ([row, current]) => {
      const item = document.querySelector(current);
      const tree = document.createElement("ul");
      tree.setAttribute("role", "tree");
      tree.innerHTML = `<li role="treeitem" tabindex="0" class="outline-none [&:focus-visible>div>a]:ring-2 [&:focus-visible>div>a]:ring-accent"><div><a class="${row}" href="#" aria-current="page">Weekly sales</a></div></li>`;
      item?.parentElement?.after(tree);
    },
    [NAV_ROW, CURRENT_ITEM] as const,
  );
  await expect.poll(() => filled(page)).toEqual(["Weekly sales"]);
  const folder = page.locator('li[role="treeitem"]', {
    hasText: "Weekly sales",
  });
  await folder.focus();
  await page.keyboard.press("Shift");
  await expect
    .poll(() => folder.evaluate((li) => li.matches(":focus-visible")))
    .toBe(true);
  const look = await folder.locator("a").evaluate((link) => ({
    outline: getComputedStyle(link).outlineStyle,
    shadow: getComputedStyle(link).boxShadow,
  }));
  expect(look).toEqual({ outline: "solid", shadow: "none" });
  await page.context().close();
});

it("leaves the search field unfilled on the search page", async () => {
  const page = await open("/search");
  expect(await filled(page)).toEqual([]);
  await page.context().close();
});

it.each([false, true])(
  "draws large items' icons at 20 px, collapsed: %s",
  async (collapsed) => {
    const page = await open("/catalog/metrics", LARGE, collapsed);
    await page.waitForSelector(CURRENT_ITEM);
    const icons = await page.evaluate(() =>
      [
        ...document.querySelectorAll<SVGElement>(
          "aside.navigation-sidebar .nav-item > svg",
        ),
      ].map((icon) => {
        const { width, height } = icon.getBoundingClientRect();
        return `${String(width)}x${String(height)}`;
      }),
    );
    expect(icons.length).toBeGreaterThan(8);
    expect([...new Set(icons)]).toEqual(["20x20"]);

    // The team menu, as the Pages rail draws it, is a row like Home.
    const row = await page.evaluate(() => {
      const rail = document.querySelector("aside.navigation-sidebar nav");
      const menu = document.createElement("span");
      menu.className = "team-switcher select-control";
      menu.innerHTML =
        '<select class="field select-input"><option>All teams</option></select>';
      rail?.append(menu);
      const size = (selector: string) => {
        const element = document.querySelector(selector);
        if (element === null) throw new Error(`no ${selector}`);
        const style = getComputedStyle(element);
        return { font: style.fontSize, row: parseFloat(style.minBlockSize) };
      };
      const item = document.querySelector("aside .nav-item[aria-current]");
      if (item === null) throw new Error("no current item");
      return {
        item: {
          font: getComputedStyle(item).fontSize,
          row: item.getBoundingClientRect().height,
        },
        menu: size(".team-switcher select"),
        choice: size(".team-switcher option"),
      };
    });
    expect(row.menu).toEqual(row.item);
    expect(row.choice).toEqual(row.item);
    await page.context().close();
  },
);
