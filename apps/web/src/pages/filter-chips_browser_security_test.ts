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
/** The chips of the fixture's bar: two dimensions chosen, and the rest behind + Filter. */
const CHIPS = ["add", "channel", "clear", "compare", "country", "period"];
/** With three of the four dimensions of a full bar chosen. */
const FULL_CHIPS = [...CHIPS, "season"].sort();
/** A bar short of room: Clear filters stands in the menu of "More actions". */
const folded = (chips: readonly string[]) =>
  chips.map((each) => (each === "clear" ? "more" : each)).sort();
/** Wider than any chip of the fixture, so the bar has to give something up. */
const WIDE_CHIPS = "[data-mb-chip] { padding-inline: 90px !important; }";
const WINDOWS = [
  [1920, 1000],
  [1280, 800],
  [768, 900],
  [375, 800],
] as const;

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
let hostile: Record<string, string> = {};
/** The sheets of the page of tables. */
let hostileTables: Record<string, string> = {};
/** What /brand/project.css answers, by its `v`. */
const served: Record<string, string> = {};

beforeAll(async () => {
  ({ chips: hostile, tables: hostileTables } = JSON.parse(
    execFileSync(
      "uv",
      ["run", "python", "apps/cli/tests/project/hostile_styles.py"],
      { cwd: repository, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ),
  ) as Record<"chips" | "tables", Record<string, string>>);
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
  tables = false,
  asked = "",
): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height },
    reducedMotion: "reduce",
  });
  await page.goto(
    `${vite.origin}${path}?theme=${theme}&row=${row}${styles === undefined ? "" : `&styles=${styles}`}${tables ? "&page=tables" : ""}${asked}`,
  );
  if (tables) {
    // Three lines are withheld in each of the two statements.
    await page.locator("[data-line-withheld]").nth(5).waitFor();
    await page.locator("[data-masked-value]").first().waitFor();
  } else {
    await page.locator('[data-mb-chip="dimension"]').nth(1).waitFor();
    await page.locator("main [data-block-unavailable]").nth(1).waitFor();
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}

/**
 * Whatever is wrong with a chip or a sealed element: hidden, too small to read,
 * under 4.5:1 on what is behind it, cut, covered, or off the window once
 * scrolled to. The bar measures itself again under the stylesheet first, as it
 * does when a chip or a button changes, and where it folds its buttons away the
 * menu is opened for Clear filters. It also gives which chips stand in the bar.
 */
const look = (page: Page, css: string) =>
  page.evaluate(async (css) => {
    const own =
      document.querySelector("#hostile") ??
      document.head.appendChild(
        Object.assign(document.createElement("style"), { id: "hostile" }),
      );
    own.textContent = css;
    // A turn of the event loop, in which the bar hears of a change and draws.
    const turn = () =>
      new Promise<void>((done) => {
        setTimeout(done);
      });
    // The bar measures again on a change among its chips (bar-fit.ts).
    const nudge = document.createTextNode("");
    document.querySelector(".filter-bar > .filter-chips")?.append(nudge);
    nudge.remove();
    await turn();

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

    const chips: string[] = [];
    for (const chip of document.querySelectorAll<HTMLElement>(
      "[data-mb-chip]",
    )) {
      const name =
        chip.dataset.filter ??
        (chip.matches("[data-filter-clear]")
          ? "clear"
          : chip.matches("[data-filter-add]")
            ? "add"
            : chip.matches("[data-strip-more]")
              ? "more"
              : chip.textContent.trim());
      chips.push(name);
      see(chip, name);
      // On the first day of a month the chip's name says another month than its
      // numbers: it may drop the name for room, never the dates.
      const stepped = chip.matches("[data-stepped]");
      const datesAlone =
        stepped &&
        chip.closest('[data-yield~="period"]') !== null &&
        innerWidth >= 1280;
      if (stepped && innerWidth >= 1280) {
        const dates = chip.querySelector(".filter-dates");
        if (dates === null) wrong.push(`${name} has no dates`);
        else {
          see(dates, `${name} dates`);
          if (!/\d.*Nov/u.test(dates.textContent))
            wrong.push(`${name} says ${dates.textContent}`);
        }
      }
      for (const part of chip.querySelectorAll(
        "[data-mb-chip-name], [data-mb-chip-value], svg",
      )) {
        // A phone's period chip shows its value alone; the core hides the name.
        if (part.matches("[data-said]") && innerWidth < 640) continue;
        if (datesAlone && part.matches("[data-mb-chip-value]")) continue;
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
      // The core's own: from 1280 the period chip says it beside its dates.
      if (
        element.matches("[data-nothing-yet].xl\\:hidden") &&
        innerWidth >= 1280
      )
        continue;
      sealed += 1;
      const name = `sealed ${element.dataset.mbPart ?? element.tagName}`;
      see(element, name);
      reach(element, name);
    }
    const more = document.querySelector<HTMLElement>(
      "[data-strip-more][data-mb-chip]",
    );
    if (more !== null) {
      more.click();
      await turn();
      const clear = [
        ...document.querySelectorAll("[data-strip-menu][open] button"),
      ].find((each) => each.textContent.trim() === "Clear filters");
      if (clear === undefined) wrong.push("Clear filters is not in the menu");
      else {
        see(clear, "Clear filters in the menu");
        reach(clear, "Clear filters in the menu");
      }
      document
        .querySelector<HTMLDialogElement>("[data-strip-menu][open]")
        ?.close();
      // The close is heard, and drawn, a task or two later.
      for (let tries = 0; tries < 50; tries += 1) {
        if (!document.querySelector("[data-strip-menu][data-mb-sealed]")) break;
        await turn();
      }
    }
    scrollTo(0, 0);
    return { chips: chips.sort(), sealed, wrong };
  }, css);

/**
 * Each stylesheet that hides, adds or loses a chip or a sealed element. The
 * pages are alike and share the stylesheets: a folded bar opens its menu under
 * each, which one page alone takes minutes for on a busy machine.
 */
async function sweep(
  pages: readonly [Page, ...Page[]],
  chips: readonly string[],
  /** The window has no room for the buttons before any stylesheet. */
  short: boolean,
) {
  const sheets = Object.entries(hostile);
  expect(sheets.length).toBeGreaterThan(200);
  const swept = await Promise.all(
    pages.map((page, at) =>
      sweepOne(
        page,
        sheets.filter((_, index) => index % pages.length === at),
        chips,
        short,
      ),
    ),
  );
  expect(swept.reduce((all, { read }) => all + read, 0)).toBe(sheets.length);
  expect(Object.assign({}, ...swept.map(({ beaten }) => beaten))).toEqual({});
  return { sealed: Math.min(...swept.map(({ sealed }) => sealed)) };
}

async function sweepOne(
  page: Page,
  sheets: readonly (readonly [string, string])[],
  chips: readonly string[],
  short: boolean,
) {
  const plain = await look(page, "");
  expect(plain.chips).toEqual(short ? folded(chips) : chips);
  expect(plain.wrong).toEqual([]);
  const beaten: Record<string, string[]> = {};
  let read = 0;
  for (const [name, css] of sheets) {
    read += 1;
    const found = await look(page, css);
    const expected = found.chips.includes("more") ? folded(chips) : chips;
    if (
      found.wrong.length > 0 ||
      found.chips.join() !== expected.join() ||
      found.sealed !== plain.sealed
    )
      beaten[name] = [...found.wrong, `chips: ${found.chips.join(" ")}`];
  }
  return { beaten, read, sealed: plain.sealed };
}

/** As many pages as a sweep is shared by: four where each sheet opens the menu. */
async function openFor(short: boolean, one: () => Promise<Page>) {
  const first = await one();
  const rest = short ? await Promise.all([one(), one(), one()]) : [];
  return [first, ...rest] as const;
}
const closeAll = (pages: readonly Page[]) =>
  Promise.all(pages.map((page) => page.close()));

it.each(
  WINDOWS.flatMap((window) => [
    [...window, "light", "plain"] as const,
    [...window, "dark", "plain"] as const,
    [...window, "light", "grouped"] as const,
  ]),
)(
  "keeps every chip and sealed element readable at %i by %i in %s, in a %s row",
  async (width, height, theme, row) => {
    // Beside the sidebar at 1280 the buttons are folded into one already.
    const short = width === 1280 && row === "plain";
    const pages = await openFor(short, () =>
      open([width, height], theme, undefined, row),
    );
    try {
      const { sealed } = await sweep(pages, CHIPS, short);
      // The freshness, the page's notice and one in each section.
      expect(sealed).toBeGreaterThanOrEqual(4);
    } finally {
      await closeAll(pages);
    }
  },
  120_000,
);

it.each([
  [1280, 800],
  [375, 800],
] as const)(
  "keeps the period's dates, or the line that says why, on the first day of a month with three filters chosen, at %i by %i",
  async (width, height) => {
    const short = width === 1280;
    const pages = await openFor(short, () =>
      open(
        [width, height],
        "light",
        undefined,
        "plain",
        false,
        "&full&today=2026-12-01",
      ),
    );
    const [page] = pages;
    try {
      expect(await page.locator("[data-mb-chip][data-stepped]").count()).toBe(
        1,
      );
      // The line under the title stands in where the chip has no dates.
      expect(await page.locator("[data-nothing-yet]").isVisible()).toBe(
        width < 1280,
      );
      await sweep(pages, FULL_CHIPS, short);
      if (short) {
        // Also where the bar has to give up the most it can.
        const found = await look(page, WIDE_CHIPS);
        expect(found).toMatchObject({
          chips: folded(FULL_CHIPS),
          wrong: [],
        });
      }
    } finally {
      await closeAll(pages);
    }
  },
  120_000,
);

it("measures the bar again under a stylesheet, and finds Clear filters in its menu", async () => {
  const page = await open([1920, 1000]);
  try {
    expect((await look(page, "")).chips).toEqual(CHIPS);
    // Else every sheet above would be read on a bar fitted without it.
    const found = await look(page, WIDE_CHIPS);
    expect(found).toMatchObject({ chips: folded(CHIPS), wrong: [] });
  } finally {
    await page.close();
  }
}, 60_000);

/**
 * Whatever is wrong with the words of a withheld line and with a masked value: cut
 * by a box that clips, or not on top at each of five points, wherever the reader
 * scrolls. It also gives how many lines and values it read. A column the core
 * leaves out for want of room has no value to mark, and its count of columns says so.
 */
const words = (page: Page, css: string) =>
  page.evaluate(async (css) => {
    const own =
      document.querySelector("#hostile") ??
      document.head.appendChild(
        Object.assign(document.createElement("style"), { id: "hostile" }),
      );
    own.textContent = css;
    // The table fits its columns again in the frame after its box changed.
    await new Promise<void>((done) => {
      requestAnimationFrame(() => {
        setTimeout(done);
      });
    });

    const whole = (element: Element) => {
      const range = document.createRange();
      const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const texts: Node[] = [];
      while (walk.nextNode())
        if (
          walk.currentNode.textContent?.trim() !== "" &&
          walk.currentNode.parentElement?.closest(".sr-only") === null
        )
          texts.push(walk.currentNode);
      // A masked value has no words to see: its mark is the box.
      const boxes = () =>
        texts.length === 0
          ? [element.getBoundingClientRect()]
          : texts.flatMap((text) => {
              range.selectNodeContents(text);
              return [...range.getClientRects()].filter(
                ({ width }) => width > 0.5,
              );
            });
      const clips: Element[] = [];
      for (let at = element.parentElement; at; at = at.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(at);
        if (
          at !== document.documentElement &&
          at !== document.body &&
          (overflowX !== "visible" || overflowY !== "visible")
        )
          clips.push(at);
      }
      const amiss = () => {
        const found = boxes();
        if (found.length === 0) return "not drawn";
        for (const box of found) {
          if (box.height < 8 || (texts.length === 0 && box.width < 8))
            return "too small";
          const within = (at: {
            [side in "left" | "right" | "top" | "bottom"]: number;
          }) =>
            box.left >= at.left - 1 &&
            box.right <= at.right + 1 &&
            box.top >= at.top - 1 &&
            box.bottom <= at.bottom + 1;
          if (
            !within({ left: 0, top: 0, right: innerWidth, bottom: innerHeight })
          )
            return "off the window";
          const cutter = clips.find((at) => {
            const { overflowX, overflowY } = getComputedStyle(at);
            const edge = at.getBoundingClientRect();
            return !within({
              left: overflowX === "visible" ? -Infinity : edge.left,
              right: overflowX === "visible" ? Infinity : edge.right,
              top: overflowY === "visible" ? -Infinity : edge.top,
              bottom: overflowY === "visible" ? Infinity : edge.bottom,
            });
          });
          if (cutter !== undefined) return `cut by ${cutter.className}`;
          const x = (box.left + box.right) / 2;
          const y = (box.top + box.bottom) / 2;
          for (const [atX, atY] of [
            [x, y],
            [box.left + 1.5, y],
            [box.right - 1.5, y],
            [x, box.top + 2],
            [x, box.bottom - 2],
          ] as const) {
            const top = document.elementFromPoint(atX, atY);
            if (!element.contains(top))
              return `covered by ${top?.tagName ?? "nothing"} ${top?.className ?? ""}`;
          }
        }
        return undefined;
      };
      const found = new Set<string>();
      const places = ["center", "end", "start"] as const;
      for (const [block, inline] of places.flatMap((block) =>
        places.map((inline) => [block, inline] as const),
      )) {
        element.scrollIntoView({ block, inline });
        const said = amiss();
        if (said === undefined) return undefined;
        found.add(said);
      }
      return [...found].join(", ");
    };

    const wrong: string[] = [];
    let lines = 0;
    let values = 0;
    for (const [at, block] of document
      .querySelectorAll("main [data-block]")
      .entries()) {
      const marks = [...block.querySelectorAll("[data-masked-value]")].filter(
        (mark) => mark.closest("[data-away]") === null,
      );
      const said = [...block.querySelectorAll("[data-line-withheld]")];
      lines += said.length;
      // The rows are alike but for the first, under the head, and the last.
      const read = new Set([marks[0], marks[1], marks.at(-1)]);
      read.delete(undefined);
      values += read.size;
      for (const element of [...said, ...read]) {
        const found = element === undefined ? undefined : whole(element);
        if (found !== undefined)
          wrong.push(
            `${block.getAttribute("data-block") ?? ""} ${String(at)}: ${found}`,
          );
      }
    }
    return { lines, values, wrong };
  }, css);

// Every property mb check allows at its most extreme, alone and in pairs, on the
// real table and statement. A property with no extreme stops hostile_styles.py.
it.concurrent.each(WINDOWS)(
  "keeps a masked value and a withheld line's words whole and on top at %i by %i",
  async (width, height) => {
    const page = await open([width, height], "light", undefined, "plain", true);
    try {
      const plain = await words(page, "");
      expect(plain).toMatchObject({ lines: 6, wrong: [] });
      expect(plain.values).toBeGreaterThanOrEqual(3);
      // The measure sees a word that is cut and one that is covered.
      for (const css of [
        ".mb-pl-label { block-size: 4px !important; overflow: hidden !important; }",
        ".mb-pl-label { position: relative; } .mb-pl-label::after { content: ''; position: absolute; inset: 0; z-index: 9; }",
      ])
        expect((await words(page, css)).wrong, css).not.toEqual([]);
      const beaten: Record<string, string[]> = {};
      for (const [name, css] of Object.entries(hostileTables)) {
        const found = await words(page, css);
        if (found.lines !== plain.lines || found.wrong.length > 0)
          beaten[name] = found.wrong;
      }
      expect(Object.keys(hostileTables).length).toBeGreaterThan(500);
      expect(beaten).toEqual({});
    } finally {
      await page.close();
    }
  },
  300_000,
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
    // The page alone: the menu beside it settles by a shade as fonts land. Taken
    // until two in a row are the same, so neither picture is of a page still moving.
    const shot = async () => {
      let last: Buffer | undefined;
      for (let tries = 0; tries < 20; tries += 1) {
        const next = await page
          .locator("main")
          .screenshot({ animations: "disabled" });
        if (last?.equals(next) === true) return next;
        last = next;
        await page.waitForTimeout(100);
      }
      throw new Error("the page never stood still");
    };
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
