// @vitest-environment node
// The look's `material: glass` (design kit, K10) in the real shell: frosted glass on
// exactly the floating layer, none under `solid`, never glass on glass, and solid
// under the settings that ask for it.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { navigation, startStack } from "../../scripts/check-ui-stack";

// Each test opens a page of the seeded stack; under load that outlasts five seconds.
vi.setConfig({ testTimeout: 30_000 });

let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  stack = await startStack(resolve("dist"));
  browser = await chromium.launch();
}, 600_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});

type Material = "solid" | "glass";

const sheets = new Map<string, { look: string; palette: string }>();
/** look.css and palette.css as mb build writes them for this material and palette. */
function brandSheets(material: Material, palette: string) {
  const key = `${material}/${palette}`;
  const found = sheets.get(key);
  if (found) return found;
  const made = JSON.parse(
    execFileSync(
      "uv",
      [
        "run",
        "--frozen",
        "python",
        "-c",
        [
          "import json, sys",
          "from metrics_book.brand.look_css import stylesheet as look",
          "from metrics_book.palettes.render import stylesheet",
          "from metrics_book.palettes.resolve import resolve",
          "colours = resolve(sys.argv[2])",
          "settings = {'material': sys.argv[1]}",
          "print(json.dumps({'look': look(settings, {}, colours), 'palette': stylesheet(colours)}))",
        ].join("\n"),
        material,
        palette,
      ],
      { cwd: resolve("../.."), encoding: "utf8" },
    ),
  ) as { look: string; palette: string };
  sheets.set(key, made);
  return made;
}

interface Open {
  material: Material;
  width?: number;
  palette?: string;
  scheme?: "light" | "dark";
  /** brand.json's component styles laid over the stack's own, group by group. */
  components?: Record<string, unknown>;
}

/** A rail whose phone bar is glass: a dark one's, the brand's colour too, is solid. */
const LIGHT_RAIL = { rail: { style: "light" } };

/** A signed-in page whose brand asks for this material. */
async function openWith(
  path: string,
  {
    material,
    width = 1280,
    palette = "harbor",
    scheme = "light",
    components = {},
  }: Open,
): Promise<Page> {
  if (!stack || !browser) throw new Error("Stack did not start");
  // Each page read spends several of the person's 60 queries a minute, and the
  // file opens the dashboard a dozen times: each page starts with the whole
  // allowance, as check-ui's shots do, so a refused read never stands in for
  // a missing frost. The limit itself is unchanged.
  await stack.freshAllowance();
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width, height: 800 },
    colorScheme: scheme,
  });
  const css = brandSheets(material, palette);
  await context.route("**/brand/brand.json", async (route) => {
    const response = await route.fetch();
    const brand = (await response.json()) as Record<string, unknown>;
    const own = brand.components as Record<string, unknown>;
    await route.fulfill({
      response,
      json: { ...brand, material, components: { ...own, ...components } },
    });
  });
  for (const [name, body] of [
    ["look.css", css.look],
    ["palette.css", css.palette],
  ] as const)
    await context.route(`**/brand/${name}`, (route) =>
      route.fulfill({ contentType: "text/css", body }),
    );
  // A Playwright wait gives up before the test does, so a hang names its step.
  context.setDefaultTimeout(20_000);
  const page = await context.newPage();
  await page.goto(path);
  await page.waitForSelector(`:root[data-material="${material}"] main`, {
    state: "attached",
  });
  // The rail (phone bar, side navigation, the command menu's keys) waits on its
  // own read of the brand and can arrive after main: a sample or a key press
  // before it finds no rail.
  await navigation(page);
  // data-material comes from brand.json, the glass's tokens from look.css,
  // which can land later: a frame between them draws no glass.
  await page.waitForFunction(
    () =>
      getComputedStyle(document.documentElement)
        .getPropertyValue("--mb-focus-width")
        .trim() !== "",
  );
  return page;
}

/** Every element drawn on frosted glass: a selector that names it, by its marks. */
function frosted(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("*")]
      .filter((element) => {
        const style = getComputedStyle(element);
        return (
          style.backdropFilter !== "none" &&
          style.visibility !== "hidden" &&
          element.getClientRects().length > 0
        );
      })
      .map((element) => {
        if (element.matches("fieldset[data-stuck]")) return "filter bar";
        if (element.matches("header.look-rail")) return "phone bar";
        if (element.matches(".pop")) return "popover";
        if (element.matches(".command-menu")) return "command menu";
        if (element.matches(".context-menu")) return "context menu";
        if (element.matches("[data-kpi-hint]")) return "kpi hint";
        return element.outerHTML.slice(0, 120);
      })
      .sort(),
  );
}

/** The element's ground as drawn: its colour, and whether a blur sits under it. */
function ground(page: Page, selector: string) {
  return page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement("i");
      probe.style.backgroundColor = "var(--mb-surface-raised)";
      document.body.append(probe);
      const raised = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        blur: style.backdropFilter,
        background: style.backgroundColor,
        raised,
        translucent: /\/ 0\.\d|rgba\(.*, 0\.\d+\)/u.test(style.backgroundColor),
        border: style.borderBottomColor,
      };
    });
}

const PAGE = "/pages/management/overview";

/** Scrolls until the filter bar sticks over the content. */
async function stickFilterBar(page: Page) {
  await page.waitForSelector("fieldset legend");
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, 400);
      return page.locator("fieldset[data-stuck]").count();
    })
    .toBe(1);
}

it("frosts exactly the floating layer under glass, and nothing under solid", async () => {
  const glass = await openWith(PAGE, { material: "glass" });
  await stickFilterBar(glass);
  await expect.poll(() => frosted(glass)).toEqual(["filter bar"]);
  const bar = await ground(glass, "fieldset[data-stuck]");
  expect(bar.blur).toContain("blur(20px)");
  expect(bar.translucent).toBe(true);

  await glass.keyboard.press("ControlOrMeta+k");
  await expect
    .poll(() => frosted(glass))
    .toEqual(["command menu", "filter bar"]);
  await glass.keyboard.press("Escape");
  await glass.context().close();

  const solid = await openWith(PAGE, { material: "solid" });
  await stickFilterBar(solid);
  await solid.keyboard.press("ControlOrMeta+k");
  await solid.waitForSelector(".command-menu[open]");
  expect(await frosted(solid)).toEqual([]);
  await solid.context().close();
});

it("draws a menu from the glass filter bar solid, and one from a resting bar as glass", async () => {
  const page = await openWith(PAGE, { material: "glass" });
  const chip = page.locator("fieldset .chip").first();
  await chip.click();
  await page.waitForSelector(".pop[data-panel]");
  // The bar rests in the page, so the menu is the outermost floating thing.
  await expect.poll(() => frosted(page)).toEqual(["popover"]);
  await page.keyboard.press("Escape");

  await stickFilterBar(page);
  await page.locator("fieldset[data-stuck] .chip").first().click();
  await page.waitForSelector(".pop[data-panel]");
  await expect.poll(() => frosted(page)).toEqual(["filter bar"]);
  const menu = await ground(page, ".pop[data-panel]");
  expect(menu.blur).toBe("none");
  expect(menu.background).toBe(menu.raised);
  await page.context().close();
});

it("frosts the phone top bar under glass and draws it solid under solid", async () => {
  const glass = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  const frostedBar = await ground(glass, "header.look-rail");
  expect(frostedBar.blur).toContain("blur(20px)");
  expect(frostedBar.translucent).toBe(true);
  await glass.context().close();

  const solid = await openWith(PAGE, {
    material: "solid",
    width: 375,
    components: LIGHT_RAIL,
  });
  const solidBar = await ground(solid, "header.look-rail");
  expect(solidBar.blur).toBe("none");
  expect(solidBar.translucent).toBe(false);
  await solid.context().close();
});

it("frosts only the phone bar at phone width, as the filter bar scrolls under it", async () => {
  const page = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  const bar = page.locator("fieldset:has(legend)").first();
  await bar.waitFor();
  await page.mouse.move(187, 600);
  // Below `sm` the filter bar is not sticky: it scrolls under the glass phone bar
  // and away, and is never glass itself, at any point on the way (K10).
  const seen = new Set<string>();
  await expect
    .poll(async () => {
      seen.add(JSON.stringify(await frosted(page)));
      await page.mouse.wheel(0, 120);
      return bar.evaluate((element) => element.getBoundingClientRect().bottom);
    })
    .toBeLessThan(0);
  seen.add(JSON.stringify(await frosted(page)));
  expect([...seen]).toEqual([JSON.stringify(["phone bar"])]);
  expect(await page.locator("fieldset[data-stuck]").count()).toBe(0);
  await page.context().close();
});

it.each(["glass", "solid"] as const)(
  "draws the dark rail's phone bar solid, in the side navigation's colour, under %s",
  async (material) => {
    const page = await openWith(PAGE, {
      material,
      width: 375,
      components: { rail: { style: "dark" } },
    });
    await page.waitForSelector(":root[data-rail='dark'] header.look-rail.dark");
    const bar = await ground(page, "header.look-rail");
    expect(bar.blur).toBe("none");
    expect(bar.translucent).toBe(false);
    expect(await frosted(page)).toEqual([]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForSelector("aside.look-rail");
    const rail = await ground(page, "aside.look-rail");
    expect(bar.background).toBe(rail.background);
    await page.context().close();
  },
);

/**
 * The spread of grey along a one-pixel row of the viewport, from 0 to 255, as the
 * compositor draws it: the whole viewport through CDP, then the row cut from it.
 * A clipped capture, Playwright's or CDP's, draws the page's flow under the
 * sticky glass bar without the blur, as text a reader never sees, so it cannot
 * prove the blur either way.
 */
async function spread(page: Page, x: number, y: number, width: number) {
  if (!browser) throw new Error("Stack did not start");
  const cdp = await page.context().newCDPSession(page);
  const shot: { data: string } = await cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  await cdp.detach();
  // Read in a blank page, so no app policy stands between the image and a canvas.
  const blank = await browser.newPage();
  try {
    return await blank.evaluate(
      async ({ data, row }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("No canvas");
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(row.x, row.y, row.width, 1).data;
        let low = 255;
        let high = 0;
        for (let index = 0; index < pixels.length; index += 4) {
          const grey =
            ((pixels[index] ?? 0) +
              (pixels[index + 1] ?? 0) +
              (pixels[index + 2] ?? 0)) /
            3;
          low = Math.min(low, grey);
          high = Math.max(high, grey);
        }
        return high - low;
      },
      { data: shot.data, row: { x, y: Math.round(y), width } },
    );
  } finally {
    await blank.close();
  }
}

it("blurs what is behind the phone bar, not only tints it", async () => {
  const page = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  const header = page.locator("header.look-rail");
  await header.waitFor();
  // Stripes of ink and page under the bar and below it, and the bar's own
  // icons hidden, so a row of pixels across the bar sees only its backdrop.
  const box = await header.evaluate((element) => {
    const stripe = document.createElement("div");
    stripe.style.cssText =
      "position:fixed;left:0;top:0;width:100%;height:200px;z-index:15;" +
      "pointer-events:none;" +
      "background:repeating-linear-gradient(90deg,var(--mb-ink) 0 6px," +
      "var(--mb-page) 6px 12px)";
    element.before(stripe);
    for (const child of element.children)
      if (child instanceof HTMLElement) child.style.visibility = "hidden";
    const { top, bottom } = element.getBoundingClientRect();
    return { top, bottom };
  });
  // Below the bar the stripes are sharp: ink against page, once both are drawn.
  const below = () => spread(page, 24, box.bottom + 40, 327);
  await expect.poll(below).toBeGreaterThan(150);
  // At harbor's 88 percent, a tint alone would let 12 percent of the stripes
  // through; the blur averages them to well under a quarter of that.
  const tintOnly = (await below()) * 0.12;
  await expect
    .poll(() => spread(page, 24, Math.round(box.top + 26), 327))
    .toBeLessThan(tintOnly / 4);
  await page.context().close();
});

it("frosts the context menu", async () => {
  const page = await openWith(
    "/catalog/lineage/dbt_model:stg_orders_base__sample_ecommerce_order_lines",
    { material: "glass" },
  );
  await page
    .getByRole("navigation", { name: "Model views" })
    .getByRole("link", { name: "Lineage" })
    .click();
  const card = page.locator(".lineage-card").first();
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  await expect
    .poll(async () => {
      if ((await page.getByRole("menu").count()) === 0)
        await card.click({ button: "right" });
      return frosted(page);
    })
    .toEqual(["context menu"]);
  await page.context().close();
});

it("draws an open menu solid once its filter bar sticks to glass under it", async () => {
  const page = await openWith(PAGE, { material: "glass" });
  await page.locator("fieldset .chip").first().click();
  await page.waitForSelector(".pop[data-panel]");
  await expect.poll(() => frosted(page)).toEqual(["popover"]);
  // The menu stays open as the page scrolls; when the bar sticks, the bar is the
  // outermost floating thing and the menu turns solid (K10).
  // One jump past the line and no more scrolling: the menu's own scroll handler
  // runs before the bar sticks, so only its watch on the bar can turn it solid.
  await jumpPastTheBar(page);
  await expect.poll(() => page.locator("fieldset[data-stuck]").count()).toBe(1);
  expect(await page.locator(".pop[data-panel]").count()).toBe(1);
  await expect.poll(() => frosted(page)).toEqual(["filter bar"]);
  await page.context().close();
});

it("lets go of the stuck bar when the window narrows below sm", async () => {
  const page = await openWith(PAGE, { material: "glass" });
  await page.locator("fieldset:has(legend)").first().waitFor();
  await jumpPastTheBar(page);
  await expect.poll(() => page.locator("fieldset[data-stuck]").count()).toBe(1);
  // Narrow without scrolling: the bar stops being sticky, so it is not glass.
  await page.setViewportSize({ width: 375, height: 800 });
  await expect.poll(() => page.locator("fieldset[data-stuck]").count()).toBe(0);
  await page.context().close();
});

/** Scrolls the page's scroller in one step to well past the filter bar. */
async function jumpPastTheBar(page: Page): Promise<void> {
  await page
    .locator("fieldset:has(legend)")
    .first()
    .evaluate((bar) => {
      let scroller: Element | null = bar.parentElement;
      while (
        scroller !== null &&
        scroller.scrollHeight <= scroller.clientHeight
      )
        scroller = scroller.parentElement;
      (scroller ?? document.scrollingElement)?.scrollBy(0, 600);
    });
}

it("frosts the raised KPI hint", async () => {
  const page = await openWith(PAGE, { material: "glass" });
  await page.locator("[data-kpi-change]").first().hover();
  await expect.poll(() => frosted(page)).toContain("kpi hint");
  await page.context().close();
});

it("draws the glass solid when the reader asks for less transparency", async () => {
  const page = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  });
  await expect
    .poll(() => ground(page, "header.look-rail"))
    .toMatchObject({ blur: "none", translucent: false });
  const bar = await ground(page, "header.look-rail");
  expect(bar.background).toBe(bar.raised);
  await page.context().close();
});

it("draws the glass solid with the input's line when the reader asks for more contrast", async () => {
  const page = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  await page.emulateMedia({ contrast: "more" });
  await expect
    .poll(() => ground(page, "header.look-rail"))
    .toMatchObject({ blur: "none", translucent: false });
  const input = await page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.color = "var(--mb-input)";
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
  expect((await ground(page, "header.look-rail")).border).toBe(input);
  await page.context().close();
});

it("keeps the glass under reduced motion", async () => {
  const page = await openWith(PAGE, {
    material: "glass",
    width: 375,
    components: LIGHT_RAIL,
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await ground(page, "header.look-rail")).blur).toContain("blur(20px)");
  await page.context().close();
});

it("puts every screen on the page colour when the brand leaves out the inset", async () => {
  const colours = async (path: string, inset: "normal" | "none") => {
    const page = await openWith(path, {
      material: "solid",
      components: { page: { inset } },
    });
    await page.waitForSelector(`:root[data-page-inset="${inset}"] .page-sheet`);
    const found = await page.evaluate(() => {
      const probe = document.createElement("i");
      document.body.append(probe);
      const role = (name: string) => {
        probe.style.color = `var(--mb-${name})`;
        return getComputedStyle(probe).color;
      };
      const made = { page: role("page"), surface: role("surface") };
      probe.remove();
      const sheet = document.querySelector(".page-sheet");
      if (sheet === null) throw new Error("No sheet");
      return { ...made, sheet: getComputedStyle(sheet).backgroundColor };
    });
    await page.context().close();
    expect(found.page).not.toBe(found.surface);
    return found;
  };
  for (const path of ["/", "/goals", "/catalog"]) {
    const none = await colours(path, "none");
    expect(none.sheet, path).toBe(none.page);
  }
  const kept = await colours("/goals", "normal");
  expect(kept.sheet).toBe(kept.surface);
}, 90_000);
