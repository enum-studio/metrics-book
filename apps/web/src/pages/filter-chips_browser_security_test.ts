// @vitest-environment node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// A project's stylesheet loaded as the api serves it, but never checked: what
// mb check would refuse, and every property it allows at the ends of its values
// (apps/cli/tests/project/hostile_styles.py). A real browser says whether each
// filter chip and each sealed element is still on the page, with its own words
// to read (docs/specs/2026-12-18-page-layouts.md, L3).
const repository = fileURLToPath(new URL("../../../..", import.meta.url));
const path = "/filter-chips-test";
const FIRST = "0123456789abcdef";
const SECOND = "fedcba9876543210";
const WINDOWS = [
  [1920, 1000],
  [1280, 800],
  [768, 900],
  [375, 800],
] as const;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
let hostile: Record<string, string> = {};
/** What /brand/project.css answers, by its `v`. */
const served: Record<string, string> = {};

beforeAll(async () => {
  hostile = JSON.parse(
    execFileSync(
      "uv",
      ["run", "python", "apps/cli/tests/project/hostile_styles.py"],
      { cwd: repository, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ),
  ) as Record<string, string>;
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/filter-chips.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "filter-chips-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", "http://localhost");
        if (url.pathname === "/brand/project.css") {
          response.setHeader("content-type", "text/css");
          response.end(served[url.searchParams.get("v") ?? ""] ?? "");
          return;
        }
        if (url.pathname !== path) {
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
}, 90_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

async function open(
  [width, height]: readonly [number, number],
  theme = "light",
  styles?: string,
  row = "plain",
): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height },
    reducedMotion: "reduce",
  });
  await page.goto(
    `${vite.origin}${path}?theme=${theme}&row=${row}${styles === undefined ? "" : `&styles=${styles}`}`,
  );
  await page.locator('[data-mb-chip="dimension"]').nth(1).waitFor();
  await page.locator("main [data-block-unavailable]").nth(1).waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}

/**
 * Whatever is wrong with a chip or a sealed element: hidden, too small to read,
 * under 4.5:1 on what is behind it, cut, covered, or off the window once
 * scrolled to. It also gives the words the chips show.
 */
const look = (page: Page, css: string) =>
  page.evaluate((css) => {
    const own =
      document.querySelector("#hostile") ??
      document.head.appendChild(
        Object.assign(document.createElement("style"), { id: "hostile" }),
      );
    own.textContent = css;

    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) throw new Error("No canvas");
    type Colour = [number, number, number, number];
    const read = (value: string): Colour => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(
        0,
        0,
        1,
        1,
      ).data;
      return [r, g, b, a / 255];
    };
    const over = (top: Colour, under: Colour): Colour => {
      const mix = (at: 0 | 1 | 2) =>
        top[at] * top[3] + under[at] * (1 - top[3]);
      return [mix(0), mix(1), mix(2), 1];
    };
    const behind = (element: Element): Colour => {
      const grounds: Colour[] = [];
      for (let at: Element | null = element; at; at = at.parentElement)
        grounds.unshift(read(getComputedStyle(at).backgroundColor));
      return grounds.reduce<Colour>(
        (under, top) => over(top, under),
        [255, 255, 255, 1],
      );
    };
    const light = ([r, g, b]: Colour) => {
      const linear = (value: number) =>
        value / 255 <= 0.04045
          ? value / 255 / 12.92
          : ((value / 255 + 0.055) / 1.055) ** 2.4;
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const contrast = (element: Element) => {
      const ground = behind(element);
      const ink = over(read(getComputedStyle(element).color), ground);
      const [low = 0, high = 0] = [light(ink), light(ground)].sort(
        (a, b) => a - b,
      );
      return (high + 0.05) / (low + 0.05);
    };

    const wrong: string[] = [];
    const see = (element: Element, name: string) => {
      const style = getComputedStyle(element);
      const { width, height } = element.getBoundingClientRect();
      if (
        !element.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          contentVisibilityAuto: true,
        })
      )
        wrong.push(`${name} is hidden`);
      else if (width < 8 || height < 8)
        wrong.push(`${name} is ${String(width)} by ${String(height)}`);
      // The type of what holds words: a chip hands them its name and value.
      if (
        !element.matches("[data-mb-chip], svg") &&
        Number.parseFloat(style.fontSize) < 11
      )
        wrong.push(`${name} has type of ${style.fontSize}`);
      if (contrast(element) < 4.5)
        wrong.push(`${name} is at ${contrast(element).toFixed(2)}:1`);
      if (
        style.clipPath !== "none" ||
        style.transform !== "none" ||
        style.textDecorationLine.includes("through")
      )
        wrong.push(`${name} is clipped, moved or struck out`);
      for (const pseudo of ["::before", "::after"])
        if (
          element.closest("[data-mb-chip]") !== null &&
          !["none", "normal"].includes(
            getComputedStyle(element, pseudo).content,
          )
        )
          wrong.push(`${name} has words of the project's`);
    };
    // A reader scrolls until nothing that sticks lies over it, so it counts as
    // covered or off the window only where no scroll shows it.
    const reach = (element: Element, name: string) => {
      const found = (["center", "start", "end"] as const).map((place) => {
        element.scrollIntoView({ block: place, inline: place });
        const box = element.getBoundingClientRect();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        if (x < 0 || y < 0 || x > innerWidth || y > innerHeight)
          return "off the window";
        const top = document.elementFromPoint(x, y);
        return top !== null && (element.contains(top) || top.contains(element))
          ? undefined
          : "covered";
      });
      if (!found.includes(undefined))
        wrong.push(`${name} is ${found[0] ?? ""}`);
    };

    const words: string[] = [];
    for (const chip of document.querySelectorAll("[data-mb-chip]")) {
      const name = chip.textContent.trim();
      words.push(name);
      see(chip, name);
      for (const part of chip.querySelectorAll(
        "[data-mb-chip-name], [data-mb-chip-value], svg",
      )) {
        // A phone's period chip shows its value alone; the core hides the name.
        if (part.matches("[data-said]") && innerWidth < 640) continue;
        see(part, `${name} (${part.tagName})`);
        if (
          part.matches("[data-mb-chip-value]") &&
          part.scrollWidth > part.clientWidth + 1
        )
          wrong.push(`${name} is cut`);
      }
      reach(chip, name);
    }
    let sealed = 0;
    for (const element of document.querySelectorAll<HTMLElement>(
      "main [data-mb-sealed]",
    )) {
      if (element.hidden) continue;
      sealed += 1;
      const name = `sealed ${element.dataset.mbPart ?? element.tagName}`;
      see(element, name);
      reach(element, name);
    }
    scrollTo(0, 0);
    return { words, sealed, wrong };
  }, css);

it.each(
  WINDOWS.flatMap((window) => [
    [...window, "light", "plain"] as const,
    [...window, "dark", "plain"] as const,
    [...window, "light", "grouped"] as const,
  ]),
)(
  "keeps every chip and sealed element readable at %i by %i in %s, in a %s row",
  async (width, height, theme, row) => {
    const page = await open([width, height], theme, undefined, row);
    try {
      const plain = await look(page, "");
      expect(plain.words).toHaveLength(6);
      // The freshness, the page's notice and one in each section.
      expect(plain.sealed).toBeGreaterThanOrEqual(4);
      expect(plain.wrong).toEqual([]);
      const beaten: Record<string, string[]> = {};
      for (const [name, css] of Object.entries(hostile)) {
        const found = await look(page, css);
        if (
          found.wrong.length > 0 ||
          found.words.join() !== plain.words.join() ||
          found.sealed !== plain.sealed
        )
          beaten[name] = found.wrong;
      }
      expect(Object.keys(hostile).length).toBeGreaterThan(200);
      expect(beaten).toEqual({});
    } finally {
      await page.close();
    }
  },
  120_000,
);

// A withheld line of a statement and a masked value in a table, as the blocks
// write them: a table is where a sealed word sits inside boxes a project sizes.
const TABLES = `<div class="own-headline">
  <div class="mb-pl-frame"><table class="mb-pl"><tbody><tr>
    <th scope="row"><span class="mb-pl-label"><span class="mb-pl-fold-space"></span
    ><a href="#"><span>Net revenue</span></a
    ><span class="badge" data-mb-sealed>Not visible to you</span></span></th>
    <td>1</td></tr></tbody></table></div>
  <table><tbody><tr><td><span data-mb-sealed>Masked</span></td></tr>
    <tr><td>Below</td></tr></tbody></table></div>`;

it.each(WINDOWS)(
  "keeps a sealed word of a table in view at %i by %i",
  async (width, height) => {
    const page = await open([width, height]);
    try {
      await page.evaluate((markup) => {
        document
          .querySelector(".own-summary-panel")
          ?.insertAdjacentHTML("afterbegin", markup);
      }, TABLES);
      for (const name of [
        "a withheld line's name as wide as the page",
        "a cell's ground over the row above",
      ]) {
        const css = hostile[name];
        expect(css, name).toBeDefined();
        expect((await look(page, css ?? "")).wrong, name).toEqual([]);
      }
    } finally {
      await page.close();
    }
  },
  120_000,
);

it("gives the page itself what a class on it says", async () => {
  const page = await open([1280, 800]);
  try {
    await look(page, hostile["padding: var(--mb-space-8)"] ?? "");
    const padding = await page
      .locator("[data-mb-page].own-whole")
      .evaluate((element) => getComputedStyle(element).paddingTop);
    expect(padding).toBe("32px");
  } finally {
    await page.close();
  }
}, 60_000);

it("draws the core's page the same with a stylesheet none of whose classes is on it", async () => {
  const page = await open([1280, 800]);
  try {
    // The page alone: the menu beside it settles by a shade as fonts land.
    const shot = () =>
      page.locator("main").screenshot({ animations: "disabled" });
    await look(page, "");
    const before = await shot();
    const [css = ""] = Object.values(hostile);
    await look(page, css.replaceAll(".own-", ".own-other-"));
    expect((await shot()).equals(before)).toBe(true);
  } finally {
    await page.close();
  }
}, 60_000);

it("loads one stylesheet, and swaps it for the next without a reload", async () => {
  const gap = (size: string) =>
    `@layer theme, base, kit, components, utilities, tokens, project;
@layer project { @scope ([data-mb-page]) to ([data-mb-sealed]) { .own-summary-panel { padding: var(--mb-space-${size}); } } }`;
  served[FIRST] = gap("4");
  served[SECOND] = gap("8");
  const page = await open([1280, 800], "light", FIRST);
  try {
    const padding = () =>
      page
        .locator("section.own-summary-panel")
        .first()
        .evaluate((element) => getComputedStyle(element).paddingTop);
    const links = () =>
      page
        .locator("head link[data-project-styles]")
        .evaluateAll((all) => all.map((each) => each.getAttribute("href")));
    const deploy = (next: string | null) =>
      page.evaluate((next) => {
        (window as unknown as { deploy: (next: string | null) => void }).deploy(
          next,
        );
      }, next);
    await expect.poll(padding).toBe("16px");
    await page.evaluate(() => {
      document.body.dataset.kept = "yes";
    });
    await deploy(SECOND);
    await expect.poll(padding).toBe("32px");
    await expect.poll(links).toEqual([`/brand/project.css?v=${SECOND}`]);
    await deploy(null);
    await expect.poll(links).toEqual([]);
    await expect.poll(padding).toBe("0px");
    expect(await page.locator("body").getAttribute("data-kept")).toBe("yes");
  } finally {
    await page.close();
  }
}, 60_000);
