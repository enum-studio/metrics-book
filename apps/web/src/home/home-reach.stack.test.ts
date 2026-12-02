// @vitest-environment node
import { join } from "node:path";
import {
  chromium,
  expect as check,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { navigation, startStack } from "../../scripts/check-ui-stack";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";

// The person's home with every section drawn: on a touch phone and tablet,
// each target is at least 44 by 44, nothing is a table, and the top bar names
// the page; with the keyboard alone, every control is reached with a visible
// ring and the menus open, choose and close.

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
beforeAll(async () => {
  stack = await startStack(join(process.cwd(), "dist"));
  browser = await chromium.launch();
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  const db = deadlinedPool(roleUrl("migrator"), 5000);
  try {
    const post = (path: string, data: unknown) =>
      context.request.post(path, { headers: { origin: stack.baseURL }, data });
    const me = (await (await context.request.get("/api/v1/me")).json()) as {
      id: string;
      email: string;
    };
    const tree = (await (
      await context.request.get("/api/v1/catalog/tree")
    ).json()) as {
      domains: { metrics: { dataset: string; name: string }[] }[];
    };
    const metrics = tree.domains.flatMap((domain) =>
      domain.metrics.map((metric) => `${metric.dataset}.${metric.name}`),
    );
    const shell = (await (
      await context.request.get("/api/v1/shell")
    ).json()) as {
      groups: { book?: boolean; pages: { path: string; kind: string }[] }[];
    };
    const page = shell.groups
      .filter((group) => group.book !== true)
      .flatMap((group) => group.pages)
      .find((each) => each.kind === "dashboard" && !each.path.includes("["));
    for (const pin of [
      { kind: "metric", target: metrics[0] },
      { kind: "metric", target: metrics[1] },
      { kind: "page", target: page?.path },
    ])
      expect((await post("/api/v1/me/pins", pin)).status()).toBe(200);
    for (const target of metrics.slice(2, 5))
      expect(
        (await post("/api/v1/me/recents", { kind: "metric", target })).status(),
      ).toBe(200);
    // Seven owned metrics, so Yours has its All button; four followed.
    for (const metric of metrics.slice(10, 17))
      await db.query(
        `insert into metric_owner (metric_key, email, assigned_by) values ($1, public.access_fold($2), public.access_fold($2)) on conflict (metric_key) do update set email = excluded.email`,
        [metric, me.email],
      );
    for (const metric of metrics.slice(20, 27))
      await db.query(
        `insert into metric_follower (user_id, metric_key) values ($1, $2) on conflict do nothing`,
        [me.id, metric],
      );
    for (const metric of metrics.slice(0, 4))
      await db.query(
        `insert into question (resource_kind, resource_key, title, asked_via, assignee_kind, assignee) values ('metric', $1, $2, 'web', 'person', $3)`,
        [metric, `Why did ${metric} move last week?`, me.id],
      );
    await db.query(
      `insert into quality_score (resource_kind, resource_key, label, area, weight, score, documentation_score, dimensions, checks, build_sha)
       values ('metric', $1, $1, null, 1, 40, 40, '[]', $2, $3)
       on conflict (resource_kind, resource_key) do update set checks = excluded.checks`,
      [
        metrics[11],
        JSON.stringify([
          {
            dimension: "tests",
            check: "tests_pass",
            points: 15,
            earned: 0.5,
            who: "measured",
            file: null,
            detail: "1 of 2 tests passing",
            required: false,
            origin: null,
          },
        ]),
        "a".repeat(40),
      ],
    );
    await db.query(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
       values($1,'reach','warning',$2,'2026-11-30','{}',true,'/catalog/metrics/'||replace($2,'.','/'))`,
      [me.id, metrics[11]],
    );
  } finally {
    await db.end();
    await context.close();
  }
}, 600_000);
afterAll(async () => {
  await browser.close();
  await stack.close();
});

async function home(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("[data-home-section=yours]").waitFor();
  await navigation(page);
  return page;
}

/** Every target on the page smaller than 44 by 44, a stretched link measured by its row. */
const smallTargets = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        "header a, header button, #main a, #main button, #main [tabindex]:not([tabindex='-1'])",
      ),
    ]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const stretched =
          getComputedStyle(element, "::after").position === "absolute";
        const box = (
          stretched
            ? (element.closest<HTMLElement>(".relative") ?? element)
            : element
        ).getBoundingClientRect();
        return {
          what:
            element.getAttribute("aria-label") ??
            element.textContent.trim().slice(0, 40),
          width: Math.round(box.width),
          height: Math.round(box.height),
        };
      })
      .filter((target) => target.width < 44 || target.height < 44),
  );

it.each([375, 768])(
  "gives every target on the home 44 by 44 at %i on a touch screen, cards for lists and the title in the top bar",
  async (width) => {
    const context = await browser.newContext({
      baseURL: stack.baseURL,
      storageState: stack.storageState,
      viewport: { width, height: 900 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await home(context);
      expect(
        await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      ).toBe(true);
      expect(await page.locator("#main table").count()).toBe(0);
      await check(page.locator("header [data-topbar-section]")).toHaveText(
        "Home",
      );
      // The h1 steps aside for the top bar's name: it stays for screen
      // readers, clipped to 1 px (shell/navigation.css), which Playwright
      // still counts as visible.
      await check(page.locator("html")).toHaveAttribute("data-section-page");
      const title = await page.locator("#main h1.page-title").boundingBox();
      expect(title).not.toBeNull();
      expect(
        Math.max(title?.width ?? 0, title?.height ?? 0),
      ).toBeLessThanOrEqual(1);
      expect(await smallTargets(page)).toEqual([]);
      // The menus' choices too.
      await page.getByRole("button", { name: "Needs attention options" }).tap();
      expect(await smallTargets(page)).toEqual([]);
      const rows = await page
        .locator(".opt-row")
        .evaluateAll((each) =>
          each.map((row) => Math.round(row.getBoundingClientRect().height)),
        );
      expect(rows.length).toBe(2);
      expect(rows.every((height) => height >= 44)).toBe(true);
    } finally {
      await context.close();
    }
  },
  120_000,
);

it("reaches every control on the home with the keyboard, each with a visible ring, and works the menus", async () => {
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width: 1280, height: 900 },
  });
  try {
    const page = await home(context);
    const controls = await page.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>(
          "#main a[href], #main button:not(:disabled), #main [tabindex]:not([tabindex='-1'])",
        ),
      ]
        .filter((element) => element.getClientRects().length > 0)
        .map((element, index) => {
          element.dataset.reach = String(index);
          return index;
        }),
    );
    expect(controls.length).toBeGreaterThan(10);
    const reached = new Set<number>();
    const unringed: string[] = [];
    for (
      let press = 0;
      press < 200 && reached.size < controls.length;
      press++
    ) {
      await page.keyboard.press("Tab");
      const focused = await page.evaluate(() => {
        const active = document.activeElement;
        if (
          !(active instanceof HTMLElement) ||
          active.dataset.reach === undefined
        )
          return null;
        const style = getComputedStyle(active);
        return {
          index: Number(active.dataset.reach),
          what: active.getAttribute("aria-label") ?? active.textContent.trim(),
          ring:
            style.outlineStyle !== "none" &&
            Number.parseFloat(style.outlineWidth) >= 2,
        };
      });
      if (focused === null) continue;
      reached.add(focused.index);
      if (!focused.ring) unringed.push(focused.what);
    }
    expect(controls.filter((index) => !reached.has(index))).toEqual([]);
    expect(unringed).toEqual([]);

    // Needs attention's menu: open, choose, close, focus back on its button.
    const options = page.getByRole("button", {
      name: "Needs attention options",
    });
    await options.focus();
    await page.keyboard.press("Enter");
    const alerts = page.getByRole("button", { name: "Alerts", exact: true });
    await check(alerts).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await check(alerts).toBeFocused();
    const put = page.waitForResponse((response) =>
      response.url().endsWith("/api/v1/me/home/preferences"),
    );
    await page.keyboard.press("Enter");
    expect((await put).status()).toBe(200);
    await check(alerts).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Enter");
    await check(alerts).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await check(alerts).toBeHidden();
    await check(options).toBeFocused();

    // A pin's menu opens and closes the same way.
    const pin = page.getByRole("button", { name: /^Pin options for / }).first();
    await pin.focus();
    await page.keyboard.press("Enter");
    await check(page.locator(".opt-row").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await check(pin).toBeFocused();

    // Yours opens all of its rows and closes them again.
    const all = page.locator("[data-home-section=yours] button[aria-expanded]");
    await all.focus();
    await page.keyboard.press("Enter");
    await check(all).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Enter");
    await check(all).toHaveAttribute("aria-expanded", "false");
  } finally {
    await context.close();
  }
}, 120_000);
