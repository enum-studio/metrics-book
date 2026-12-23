// @vitest-environment node
// A brand's choices for the rail, in the real shell: nav_item `filled` fills one row,
// the current page's, and rail.items `large` sizes every row and icon alike.
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { brandJson } from "../../../api/test/brand";
import { startTestApi } from "./test-api";
import type { Shell } from "../pages/data";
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

/** The cookie of a signed-in viewer. */
const person = async () =>
  await (
    await fetch(`${api.origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles: ["viewer"] }),
    })
  ).text();

async function open(
  path: string,
  look: typeof FILLED | typeof LARGE = FILLED,
  {
    collapsed = false,
    groups,
  }: {
    collapsed?: boolean;
    groups?: Shell["groups"];
  } = {},
): Promise<Page> {
  const cookie = await person();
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
  if (groups)
    await context.route("**/api/v1/shell", (route) =>
      route.fulfill({
        json: {
          days: { today: "2026-11-24", through: "2026-11-23" },
          guides: [],
          guide_jobs: [],
          filters: [],
          groups,
          exports: [],
          csv: true,
          ui: { enabled: true, sections: { off: [] }, links: {} },
        } satisfies Shell,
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

/** The sidebar's pages: one group for everyone, and a team's, which brings the team menu. */
const page = (path: string, title: string) => ({
  path,
  title,
  kind: "dashboard" as const,
  subpages: [],
  badge: null,
  icon: null,
});
const GROUPS: Shell["groups"] = [
  {
    name: "Management",
    pages: [
      {
        ...page("sales/overview", "Sales overview"),
        subpages: [
          { path: "sales/overview/mix", title: "Sales mix", tab: "Mix" },
        ],
      },
    ],
  },
  {
    name: "Finance",
    teams: ["finance"],
    pages: [page("finance/overview", "Finance overview")],
  },
];

it.each([false, true])(
  "draws large items and the team menu alike, collapsed: %s",
  async (collapsed) => {
    const page = await open("/catalog", LARGE, { collapsed, groups: GROUPS });
    await page.waitForSelector(CURRENT_ITEM);
    const rail = page.locator("aside.navigation-sidebar");
    await rail.getByRole("link", { name: "Sales overview" }).waitFor();
    const menu = rail.getByRole("combobox", { name: "Team" });
    await menu.waitFor();

    // The team decides what Home and the pages show, so it comes first.
    await expect
      .poll(() =>
        rail
          .locator('select[aria-label="Team"], .nav-item[href="/"]')
          .evaluateAll((found) => found.map((each) => each.tagName)),
      )
      .toEqual(["SELECT", "A"]);

    // Collapsed, a page's row is no .nav-item and the team menu is an icon.
    const icons = await rail
      .locator(".nav-item > svg, .nav-row > svg, .select-trigger-icon > svg")
      .evaluateAll((found) =>
        found.map((icon) => {
          const { width, height } = icon.getBoundingClientRect();
          return `${String(width)}x${String(height)}`;
        }),
      );
    expect(icons.length).toBeGreaterThan(8);
    expect([...new Set(icons)]).toEqual(["20x20"]);
    expect(await rail.locator(".select-trigger-icon > svg").count()).toBe(
      collapsed ? 1 : 0,
    );

    const item = await page.locator(`aside${CURRENT_ITEM}`).evaluate((row) => ({
      font: getComputedStyle(row).fontSize,
      row: row.getBoundingClientRect().height,
    }));
    const closed = await menu.evaluate((select) => ({
      font: getComputedStyle(select).fontSize,
      row: select.getBoundingClientRect().height,
    }));
    expect(closed.font).toBe(item.font);
    // Open, the menu holds a small "Team" above the team's name.
    if (collapsed) expect(closed.row).toBe(item.row);
    else expect(closed.row).toBeGreaterThan(item.row);
    // A sub page is one pixel smaller, once its page's fold is open. The
    // collapsed rail leaves it and the fold out.
    const fold = rail.getByRole("button", {
      name: "Show pages of Sales overview",
    });
    expect(await fold.count()).toBe(collapsed ? 0 : 1);
    const mix = rail.getByRole("link", { name: "Mix" });
    expect(await mix.count()).toBe(0);
    if (!collapsed) await fold.click();
    expect(await mix.count()).toBe(collapsed ? 0 : 1);
    if (!collapsed)
      expect(await mix.evaluate((row) => getComputedStyle(row).fontSize)).toBe(
        `${String(parseFloat(item.font) - 1)}px`,
      );
    // A closed picker's choices have no box, only their least height.
    expect(
      await menu
        .locator("option")
        .first()
        .evaluate((choice) => ({
          font: getComputedStyle(choice).fontSize,
          row: parseFloat(getComputedStyle(choice).minBlockSize),
        })),
    ).toEqual(item);
    await page.context().close();
  },
);

it.each([200, 232, 480])(
  "keeps a wide logo, the bell and the collapse button inside a column dragged to %i px",
  async (width) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      extraHTTPHeaders: { cookie: await person() },
    });
    const paths = brandJson().paths;
    await context.route("**/brand/brand.json", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(
          brandJson({
            paths: {
              ...paths,
              logo: "/brand/wide.svg",
              logo_dark: "/brand/wide.svg",
            },
          }),
        ),
      }),
    );
    await context.route("**/brand/wide.svg", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 24" width="160" height="24"><rect width="160" height="24"/></svg>',
      }),
    );
    const page = await context.newPage();
    await page.addInitScript((stored) => {
      localStorage.setItem("mb-nav-width", String(stored));
    }, width);
    await page.goto(`${api.origin}/`);
    const column = page.locator("aside.navigation-sidebar");
    const logo = column.locator('img[alt="Acme Metrics"]');
    await expect
      .poll(
        () => logo.evaluate((img) => (img as HTMLImageElement).naturalWidth),
        // The logo loads after the page: a busy machine takes over a second.
        { timeout: 10_000 },
      )
      .toBe(160);
    const row = await column.evaluate((side) => {
      const box = (selector: string) => {
        const found = side.querySelector(selector)?.getBoundingClientRect();
        if (found === undefined) throw new Error(`No ${selector}`);
        return { left: found.left, right: found.right };
      };
      return {
        side: side.getBoundingClientRect().width,
        logo: box("img"),
        bell: box('[aria-label^="Alerts"]'),
        collapse: box('[aria-label="Collapse the navigation"]'),
      };
    });
    expect(row.side).toBe(width);
    // All of the logo while there is room, and a smaller one when there is not.
    expect(row.logo.right - row.logo.left).toBe(
      Math.min(160, row.bell.left - 8 - row.logo.left),
    );
    expect(row.bell.right).toBeLessThanOrEqual(row.collapse.left);
    expect(row.collapse.right).toBeLessThanOrEqual(width - 8);
    expect(row.collapse.right).toBeGreaterThanOrEqual(width - 10);
    await context.close();
  },
);

it("names a compact rail's icon in front of the page, right beside it", async () => {
  const page = await open("/catalog", FILLED, { collapsed: true });
  const icon = page.locator("aside.navigation-sidebar a[href='/catalog']");
  await icon.hover();
  const tip = page.locator(".rail-tip");
  // In the top layer, so nothing on the page can cover it.
  await expect
    .poll(() => tip.evaluate((shown) => shown.matches(":popover-open")))
    .toBe(true);
  const [beside, at] = [await tip.boundingBox(), await icon.boundingBox()];
  if (beside === null || at === null) throw new Error("No label");
  expect(beside.x).toBe(at.x + at.width + 10);
  expect(beside.y + beside.height / 2).toBeCloseTo(at.y + at.height / 2, 0);
  await page.mouse.move(900, 700);
  await expect.poll(() => tip.isVisible()).toBe(false);
  await page.context().close();
});

// A page's sub pages start folded under a chevron that opens them in place, in
// the open sidebar at 1280 and in the phone menu at 375 alike.
it.each([1280, 375])(
  "folds a page's sub pages under a chevron that opens them without leaving the page, at %i px",
  async (width) => {
    const page = await open("/catalog", FILLED, { groups: GROUPS });
    await page.setViewportSize({ width, height: 812 });
    const nav =
      width < 1024
        ? page.getByRole("dialog", { name: "Navigation" })
        : page.locator("aside.navigation-sidebar");
    if (width < 1024)
      await page.getByRole("button", { name: "Open the navigation" }).click();
    const fold = nav.getByRole("button", {
      name: "Show pages of Sales overview",
    });
    await fold.waitFor();
    expect(await fold.getAttribute("aria-expanded")).toBe("false");
    expect(await nav.getByRole("link", { name: "Mix" }).count()).toBe(0);
    await fold.click();
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
    await nav.getByRole("link", { name: "Mix" }).waitFor();
    expect(new URL(page.url()).pathname).toBe("/catalog");
    // The chevron sits on its page's row, inside the menu, with nothing to
    // scroll sideways.
    const row = await nav
      .getByRole("link", { name: "Sales overview" })
      .boundingBox();
    const chevron = await fold.boundingBox();
    const menu = await nav.boundingBox();
    if (row === null || chevron === null || menu === null)
      throw new Error("The menu is not drawn");
    expect(chevron.y + chevron.height / 2).toBeGreaterThan(row.y);
    expect(chevron.y + chevron.height / 2).toBeLessThan(row.y + row.height);
    expect(chevron.x + chevron.width).toBeLessThanOrEqual(
      menu.x + menu.width + 0.5,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await fold.press("Enter");
    expect(await fold.getAttribute("aria-expanded")).toBe("false");
    await page.context().close();
  },
);
