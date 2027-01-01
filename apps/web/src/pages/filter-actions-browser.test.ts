// @vitest-environment node
import {
  chromium,
  type Browser,
  type Page,
  type Route,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// The buttons at the right edge of a phone's filter strip (filter-bar.tsx,
// StripEnd), on the page filter-chips.fixture.tsx draws. Its box holds two,
// alert and export: one is left by hiding the alert, four by adding two.
// `?hide=` hides from the first draw on. `?moved` draws the same page on a
// layout that puts the buttons beside the title at tablet width
// (filter-actions.fixture.ts).
const path = "/filter-actions-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  const look = sampleLook();
  const html = (
    hide: string,
    script: string,
  ) => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${look}<style>${hide} { display: none !important }</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/${script}"></script></body></html>`;
  vite = await startTestVite({
    name: "filter-actions-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", "http://localhost");
        if (url.pathname !== path) {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        const hide = url.searchParams.get("hide") ?? "[data-nothing]";
        const script = url.searchParams.has("moved")
          ? "filter-actions.fixture.ts"
          : "filter-chips.fixture.tsx";
        void server
          .transformIndexHtml(path, html(hide, script))
          .then((page) => {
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

const ALERT = "[data-metric-alert-action]";

async function open(
  width: number,
  {
    hide,
    exporting,
    moved = false,
  }: {
    hide?: string;
    exporting?: (route: Route) => void;
    /** On the layout that moves the buttons at tablet width. */
    moved?: boolean;
  } = {},
): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    reducedMotion: "reduce",
  });
  if (exporting)
    await page.route("**/api/v1/pages/**/export", (route) => {
      exporting(route);
    });
  const hidden = hide === undefined ? "" : `&hide=${encodeURIComponent(hide)}`;
  const layout = moved ? "&moved" : "";
  await page.goto(
    `${vite.origin}${path}?theme=light&row=plain${hidden}${layout}`,
  );
  // Attached: a case hides chips.
  await page
    .locator('[data-mb-chip="dimension"]')
    .nth(1)
    .waitFor({ state: "attached" });
  await page.locator("[data-strip-end] [data-export-menu]").waitFor({
    state: "attached",
  });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}

/** What stands at the strip's end, with the strip scrolled `to` one side. */
const look = (page: Page, to: "start" | "end") =>
  page.evaluate(async (to) => {
    const one = (selector: string) => {
      const found = document.querySelector<HTMLElement>(selector);
      if (found === null) throw new Error(`no ${selector}`);
      return found;
    };
    const strip = one(".page-controls");
    strip.scrollTo({ left: to === "start" ? 0 : strip.scrollWidth });
    // The fold follows a resize observer, which reports with the next frame.
    for (let frame = 0; frame < 3; frame += 1)
      await new Promise(requestAnimationFrame);
    const end = one("[data-strip-end]");
    const box = end.getBoundingClientRect();
    const [first, second] = [
      ...strip.querySelectorAll<HTMLElement>("[data-mb-chip]"),
    ].map((chip) => chip.getBoundingClientRect());
    if (first === undefined || second === undefined)
      throw new Error("no chips");
    const gap = Number.parseFloat(
      getComputedStyle(one(".page-controls fieldset")).columnGap,
    );
    // Every point from the buttons' left edge to their right one is theirs, a pixel
    // in from each, since a place may fall between two. `short` tells how far the
    // right one is from the window's.
    const through: number[] = [];
    for (let x = box.left + 1; x < Math.min(innerWidth, box.right) - 1; x += 4)
      for (const y of [box.top + 1, box.top + box.height / 2, box.bottom - 1])
        if (!end.contains(document.elementFromPoint(x, y))) through.push(x);
    return {
      folded: end.hasAttribute("data-folded"),
      short: innerWidth - box.right,
      through,
      // Room beside the buttons over what a chip and a half take.
      spare:
        box.left -
        Number.parseFloat(getComputedStyle(strip).paddingLeft) -
        (first.width + gap + second.width / 2),
    };
  }, to);

/** The names Tab reaches from where the focus is, over `presses` presses. */
async function tabbed(page: Page, presses: number) {
  const names: string[] = [];
  for (let press = 0; press < presses; press += 1) {
    await page.keyboard.press("Tab");
    names.push(await focused(page));
  }
  return names;
}

const THIRD = `<button type="button" class="mb-button"><span class="button-words">Third</span></button><button type="button" class="mb-button"><span class="button-words">Fourth</span></button>`;

/** Waits for what follows a resize observer or a resize. */
const settled = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 4; frame += 1)
      await new Promise(requestAnimationFrame);
  });

/** The focused element's name. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const at = document.activeElement;
    return (
      at?.getAttribute("aria-label") ?? at?.textContent.trim() ?? "nothing"
    );
  });

const addButtons = async (page: Page) => {
  await page.evaluate((third) => {
    document
      .querySelector("[data-strip-end] .filter-actions")
      ?.insertAdjacentHTML("beforeend", third);
  }, THIRD);
  await settled(page);
};

const CASES = [
  { buttons: "one", names: ["Export"], folded: false },
  { buttons: "two", names: ["Set up alert", "Export"], folded: undefined },
  {
    buttons: "four",
    names: ["Set up alert", "Export", "Third", "Fourth"],
    folded: true,
  },
  { buttons: "worded", names: ["Set up alert", "Export"], folded: true },
] as const;

it.each(
  [375, 639].flatMap((width) => CASES.map((each) => ({ width, ...each }))),
)(
  "keeps $buttons buttons at the edge of a $width strip, with a chip and a half beside them",
  async ({ width, buttons, names, folded }) => {
    const page = await open(width, buttons === "one" ? { hide: ALERT } : {});
    try {
      if (buttons === "four" || buttons === "worded")
        await page.evaluate(
          ([buttons, third]) => {
            const box = document.querySelector(
              "[data-strip-end] .filter-actions",
            );
            if (buttons === "worded") box?.setAttribute("data-labels", "words");
            else box?.insertAdjacentHTML("beforeend", third);
          },
          [buttons, THIRD] as const,
        );
      for (const to of ["start", "end"] as const) {
        const found = await look(page, to);
        expect(found.short).toBeCloseTo(0, 0);
        expect(found.through).toEqual([]);
        expect(found.spare).toBeGreaterThanOrEqual(-0.5);
        // At 639 there is room for more, so only the narrow strip is sure.
        if (width === 375 && folded !== undefined)
          expect(found.folded).toBe(folded);
      }
      const more = page.getByRole("button", { name: "More actions" });
      if (await more.isVisible()) {
        await more.focus();
        await page.keyboard.press("Enter");
        const sheet = page.getByRole("dialog", { name: "Actions" });
        await sheet.waitFor();
        for (const name of names)
          expect(
            await sheet.getByRole("button", { name }).isVisible(),
            name,
          ).toBe(true);
        // The first button has the focus; Tab reaches the others.
        expect(await tabbed(page, names.length - 1)).toEqual(names.slice(1));
        await page.keyboard.press("Escape");
        await sheet.waitFor({ state: "hidden" });
        await expect
          .poll(() =>
            page.evaluate(() =>
              document.activeElement?.getAttribute("aria-label"),
            ),
          )
          .toBe("More actions");
      } else {
        await page
          .locator("[data-strip-end] .mb-button:visible")
          .first()
          .focus();
        expect(await tabbed(page, names.length - 1)).toEqual(names.slice(1));
      }
    } finally {
      await page.close();
    }
  },
  60_000,
);

const ALONE = "[data-views], .page-filters > [data-fresh]";
it.each(
  [375, 639].flatMap((width) => [
    {
      width,
      chips: "one",
      hide: `.filter-chips > [data-mb-chip] ~ [data-mb-chip], ${ALONE}`,
    },
    { width, chips: "no", hide: `.filter-chips > [data-mb-chip], ${ALONE}` },
  ]),
)(
  "keeps the buttons at the right edge of a $width strip with $chips chip",
  async ({ width, hide }) => {
    const page = await open(width, { hide });
    try {
      await settled(page);
      const short = await page.evaluate(
        () =>
          innerWidth -
          (document.querySelector("[data-strip-end]")?.getBoundingClientRect()
            .right ?? 0),
      );
      expect(short).toBeCloseTo(0, 0);
    } finally {
      await page.close();
    }
  },
  60_000,
);

const EXPORTS = [
  {
    state: "pending",
    role: "status",
    text: "Preparing PDF",
    // Never answered.
    exporting: () => undefined,
  },
  {
    state: "refused",
    role: "alert",
    text: "answered 422",
    exporting: (route: Route) => {
      void route.fulfill({
        status: 422,
        contentType: "application/json",
        body: "{}",
      });
    },
  },
  {
    state: "ready",
    role: "link",
    text: "Download PDF",
    exporting: (route: Route) => {
      void route.fulfill({
        status: 200,
        contentType: "application/pdf",
        // A file is offered only to whom it was read for: the fixture's viewer.
        headers: { "x-answered-for": "person:viewer:v1" },
        body: "x",
      });
    },
  },
] as const;

it.each(
  EXPORTS.flatMap((each) =>
    [false, true].map((folded) => ({ ...each, folded })),
  ),
)(
  "shows a $state export over a 375 strip (folded: $folded)",
  async ({ role, text, exporting, folded }) => {
    const page = await open(375, {
      exporting,
      ...(!folded && { hide: ALERT }),
    });
    try {
      const more = page.getByRole("button", { name: "More actions" });
      if (folded) {
        await addButtons(page);
        await more.click();
      }
      await page
        .locator("[data-strip-end]")
        .getByRole("button", { name: "Export" })
        .click();
      await page.getByRole("button", { name: "PDF" }).click();
      const said = page.getByRole(role).filter({ hasText: text });
      await said.waitFor();
      if (folded) {
        await page.keyboard.press("Escape");
        await page
          .getByRole("dialog", { name: "Actions" })
          .waitFor({ state: "hidden" });
      }
      await settled(page);
      // The line took no width from the chips and folded nothing.
      expect(await more.isVisible()).toBe(folded);
      expect(await focused(page)).toBe(folded ? "More actions" : "Export");
      expect(await said.isVisible()).toBe(true);
      // Nothing lies over it, and the strip does not fade it away.
      expect(
        await said.evaluate((line) => {
          const box = line.getBoundingClientRect();
          return line.contains(
            document.elementFromPoint(
              box.left + box.width / 2,
              box.top + box.height / 2,
            ),
          );
        }),
      ).toBe(true);
      expect(
        await page
          .locator(".page-controls")
          .evaluate((strip) => getComputedStyle(strip).maskImage),
      ).toBe("none");
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("moves the focus with the buttons into the one button and out of it", async () => {
  const page = await open(375, { hide: ALERT });
  try {
    await page.getByRole("button", { name: "Export" }).focus();
    await addButtons(page);
    expect(await focused(page)).toBe("More actions");
    await page.evaluate(() => {
      for (const each of document.querySelectorAll(
        "[data-strip-end] .filter-actions > button",
      ))
        each.remove();
    });
    await settled(page);
    expect(await focused(page)).toBe("Export");
  } finally {
    await page.close();
  }
}, 60_000);

it("keeps a pending export when the window crosses 640 and back", async () => {
  const page = await open(375, { exporting: () => undefined, hide: ALERT });
  try {
    await page
      .locator("[data-strip-end]")
      .getByRole("button", { name: "Export" })
      .click();
    await page.getByRole("button", { name: "PDF" }).click();
    const said = page.getByRole("status").filter({ hasText: "Preparing PDF" });
    await said.waitFor();
    for (const width of [800, 375]) {
      await page.setViewportSize({ width, height: 800 });
      await settled(page);
      expect(await said.isVisible(), String(width)).toBe(true);
    }
  } finally {
    await page.close();
  }
}, 60_000);

// From 1024 the row holds Save too, ahead of the alert, and the focus stays on the
// button the sheet had it on.
it.each([640, 800, 1280])(
  "closes the sheet when the window grows to %i",
  async (width) => {
    const page = await open(375);
    try {
      await addButtons(page);
      await page.getByRole("button", { name: "More actions" }).click();
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => page.locator("dialog[open]").count()).toBe(0);
      await settled(page);
      expect(await focused(page)).toBe("Set up alert");
    } finally {
      await page.close();
    }
  },
  60_000,
);

// The buttons stand in a dialog that is not open here, so the focus comes back only
// because the stylesheet shows its box.
it.each(["Save", "Set up alert", "Export"])(
  "gives the focus back to %s when Escape closes what it opened",
  async (name) => {
    const page = await open(1280);
    try {
      const button = page.getByRole("button", { name, exact: true });
      await button.click();
      await expect
        .poll(() => button.getAttribute("aria-expanded"))
        .toBe("true");
      await page.keyboard.press("Escape");
      await expect
        .poll(() => button.getAttribute("aria-expanded"))
        .toBe("false");
      expect(await focused(page)).toBe(name);
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("focuses the first button when the window grows past a focused More button", async () => {
  const page = await open(375);
  try {
    await addButtons(page);
    await page.getByRole("button", { name: "More actions" }).focus();
    await page.setViewportSize({ width: 800, height: 800 });
    await expect.poll(() => focused(page)).toBe("Set up alert");
  } finally {
    await page.close();
  }
}, 60_000);

it("draws no box of its own around the buttons from 640", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width: 768, height: 900 } });
  try {
    await page.goto(`${vite.origin}${path}?theme=light&row=plain`);
    await page.locator(".filter-actions [data-export-menu]").waitFor();
    for (const box of ["[data-strip-end]", "[data-strip-menu]"])
      expect(
        await page
          .locator(box)
          .evaluate((element) => getComputedStyle(element).display),
      ).toBe("contents");
    expect(await page.locator("[data-strip-more]").isVisible()).toBe(false);
  } finally {
    await page.close();
  }
}, 60_000);

/** Answers what a pin asks, then pins the page as the `P` key does. */
async function pin(page: Page) {
  await page.route("**/api/v1/me/**", (route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: route.request().url().includes("/saved/state")
        ? '{"pinned":true,"saved":false,"folder_id":null}'
        : "{}",
    });
  });
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("mb:resource-command", { detail: { action: "pin" } }),
    );
  });
  const undo = page.getByRole("button", { name: "Undo" });
  await undo.waitFor();
  // The notice stays while the focus is in it.
  await undo.focus();
}

/** Each of the two is on top where it stands, and neither lies over the other. */
const apart = (page: Page) =>
  page.evaluate(() => {
    const [one, two] = [".saved-undo", "[data-export-notice]"].map(
      (selector) => {
        const found = document.querySelector(selector);
        if (found === null) throw new Error(`no ${selector}`);
        const box = found.getBoundingClientRect();
        const seen = found.contains(
          document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          ),
        );
        return { box, seen };
      },
    );
    if (one === undefined || two === undefined) throw new Error("no notices");
    return (
      one.seen &&
      two.seen &&
      (one.box.bottom <= two.box.top ||
        two.box.bottom <= one.box.top ||
        one.box.right <= two.box.left ||
        two.box.right <= one.box.left)
    );
  });

const choosePdf = async (page: Page) => {
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "PDF", exact: true }).click();
};

it.each(
  [375, 768].flatMap((width) =>
    EXPORTS.filter(({ state }) => state !== "pending").map((each) => ({
      width,
      ...each,
    })),
  ),
)(
  "keeps a $state export apart from Save's notice at $width, until dismissed",
  async ({ width, state, role, text, exporting }) => {
    // On a phone two buttons may fold, so the alert goes and Export stands.
    const page = await open(width, {
      exporting,
      ...(width === 375 && { hide: ALERT }),
    });
    try {
      await choosePdf(page);
      const said = page.getByRole(role).filter({ hasText: text });
      await said.waitFor();
      expect(await page.getByRole(role).filter({ hasText: text }).count()).toBe(
        1,
      );
      await pin(page);
      await settled(page);
      expect(await apart(page)).toBe(true);
      const close = page.getByRole("button", {
        name: state === "refused" ? "Dismiss error" : "Dismiss download",
      });
      await close.focus();
      await page.keyboard.press("Enter");
      await said.waitFor({ state: "detached" });
      await expect.poll(() => focused(page)).toBe("Export");
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("focuses the one button after dismissing under a folded strip", async () => {
  const page = await open(375, { exporting: EXPORTS[1].exporting });
  try {
    await addButtons(page);
    await page.getByRole("button", { name: "More actions" }).click();
    await choosePdf(page);
    // The page around it may say something of its own.
    const sheet = page.getByRole("dialog", { name: "Actions" });
    await sheet.getByRole("alert").waitFor();
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Dismiss error" }).click();
    await expect.poll(() => focused(page)).toBe("More actions");
  } finally {
    await page.close();
  }
}, 60_000);

/** The export's box beside the title, where the moved layout has it at 800. */
const BESIDE_TITLE = ".page-actions [data-export-menu]";
const ON_BAR = ".filter-actions [data-export-menu]";

it.each(EXPORTS.filter(({ state }) => state !== "pending"))(
  "keeps an export that ends $state while a layout moves its buttons",
  async ({ role, text, exporting }) => {
    const held: Route[] = [];
    const page = await open(1280, {
      moved: true,
      exporting: (route) => held.push(route),
    });
    let saved = 0;
    page.on("download", () => {
      saved += 1;
    });
    const wait = page.getByRole("status").filter({ hasText: "Preparing PDF" });
    const said = page.getByRole(role).filter({ hasText: text });
    try {
      await choosePdf(page);
      await wait.waitFor();
      await page.setViewportSize({ width: 800, height: 800 });
      await page.locator(BESIDE_TITLE).waitFor();
      expect(await page.locator(ON_BAR).count()).toBe(0);
      expect(await wait.isVisible()).toBe(true);
      await expect.poll(() => held.length).toBe(1);
      for (const route of held) exporting(route);
      await said.waitFor();
      for (const [width, place] of [
        [375, ON_BAR],
        [800, BESIDE_TITLE],
        [1280, ON_BAR],
      ] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.locator(place).waitFor({ state: "attached" });
        await said.waitFor();
      }
      await settled(page);
      expect(saved).toBe(role === "link" ? 1 : 0);
    } finally {
      await page.close();
    }
  },
  60_000,
);

it.each(["Export", "Set up alert"])(
  "leaves the %s menu working when its buttons move under it",
  async (name) => {
    const page = await open(1280, { moved: true });
    try {
      const button = page.getByRole("button", { name, exact: true });
      await button.click();
      await page.setViewportSize({ width: 800, height: 800 });
      // The buttons move at once, and the open menu goes with where they stood.
      await page.keyboard.press("Escape");
      await page.locator(BESIDE_TITLE).waitFor();
      expect(await page.locator("dialog[open], [role=dialog]").count()).toBe(0);
      expect(await button.getAttribute("aria-expanded")).toBe("false");
      await button.click();
      expect(await button.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("closes the phone's sheet cleanly when the window grows and the buttons move", async () => {
  const page = await open(375, { moved: true, exporting: () => undefined });
  try {
    await addButtons(page);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.setViewportSize({ width: 800, height: 800 });
    await page.locator(BESIDE_TITLE).waitFor();
    expect(await page.locator("dialog[open]").count()).toBe(0);
    await choosePdf(page);
    await page
      .getByRole("status")
      .filter({ hasText: "Preparing PDF" })
      .waitFor();
  } finally {
    await page.close();
  }
}, 60_000);

// From 1280 the bar is one line: its quiet parts get shorter as the bar does
// (dashboard.css). `?full` fills it, with the sidebar open.
const bar = (page: Page) =>
  page.evaluate(() => {
    const found = document.querySelector<HTMLElement>("fieldset.page-filters");
    if (found === null) throw new Error("no bar");
    const drawn = (selector: string) =>
      [...found.querySelectorAll<HTMLElement>(selector)].filter(
        (each) => each.getClientRects().length > 0,
      );
    const box = (each: Element) => each.getBoundingClientRect();
    const chips = drawn("[data-mb-chip], .view-new");
    const buttons = drawn(".filter-end :is(button, [data-fresh])");
    const first = Math.min(...chips.map((each) => box(each).top));
    return {
      height: Math.round(box(found).height),
      lines: new Set(
        chips.map((each) => Math.round((box(each).top - first) / 34)),
      ).size,
      // The buttons stand on the first line, at the right.
      apart: Math.max(
        ...buttons.map((each) => Math.abs(box(each).top - first)),
      ),
      short: Math.round(
        box(found).right -
          Number.parseFloat(getComputedStyle(found).paddingRight) -
          Math.max(...buttons.map((each) => box(each).right)),
      ),
      over: found.scrollWidth - found.clientWidth,
      cut: chips.filter((each) => each.scrollWidth > each.clientWidth + 1)
        .length,
      narrow: drawn(".filter-actions .mb-button").filter(
        (each) => box(each).width < 32,
      ).length,
    };
  });

const full = async (width: number, query = "") => {
  const page = await open(width);
  await page.goto(`${page.url()}&full${query}`);
  await page.locator("[data-strip-end] .u-chip").waitFor({ state: "attached" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await settled(page);
  return page;
};

it.each([
  // What is left over: at 1280 even one chosen dimension takes a second line,
  // and three do until 1920.
  { width: 1280, chosen: 1, lines: 2 },
  { width: 1440, chosen: 1, lines: 1 },
  { width: 1600, chosen: 1, lines: 1 },
  { width: 1920, chosen: 1, lines: 1 },
  { width: 1280, chosen: 3, lines: 2 },
  { width: 1600, chosen: 3, lines: 2 },
  { width: 1920, chosen: 3, lines: 1 },
])(
  "keeps the buttons on the first line of a $width bar with $chosen chosen ($lines)",
  async ({ width, chosen, lines }) => {
    const page = await full(width, `&chosen=${String(chosen)}`);
    try {
      const found = await bar(page);
      expect(found.lines).toBe(lines);
      expect(found.apart).toBeLessThanOrEqual(4);
      if (lines === 1) expect(found.height).toBeLessThan(60);
      expect(found.short).toBe(0);
      expect(found.over).toBeLessThanOrEqual(0);
      expect(found.cut).toBe(0);
      expect(found.narrow).toBe(0);
      for (const name of [
        "Read by 3 people and 3 agents",
        "Set up alert",
        "Save view",
        "Export",
        "Clear filters",
      ])
        expect(
          await page.getByRole("button", { name, exact: true }).count(),
          name,
        ).toBe(1);
      const usage = page.locator("[data-strip-end] .u-chip");
      expect(await usage.locator(".u-total").getAttribute("data-total")).toBe(
        "6",
      );
      expect(await usage.locator(".u-total").isVisible()).toBe(true);
      expect(await usage.getAttribute("title")).toContain(
        "Read by 3 people and 3 agents",
      );
    } finally {
      await page.close();
    }
  },
  60_000,
);

it("says no full day yet in a short chip, and the sentence on hover", async () => {
  const page = await full(1600, "&chosen=1&period=today");
  try {
    const compare = page.locator("[data-compare]");
    expect(await compare.locator(".filter-dates-short").isVisible()).toBe(true);
    expect(await compare.locator(".filter-dates").isVisible()).toBe(false);
    expect(await compare.getAttribute("title")).toBe(
      "No complete day to compare yet",
    );
  } finally {
    await page.close();
  }
}, 60_000);

it("keeps the strip of a 375 bar as it was", async () => {
  const page = await full(375, "&chosen=1");
  try {
    // One sideways strip: the chips' box takes no part and the count is left out.
    expect(
      await page
        .locator(".filter-chips")
        .evaluate((each) => getComputedStyle(each).display),
    ).toBe("contents");
    expect(await page.locator("[data-strip-end] .u-chip").isVisible()).toBe(
      false,
    );
    const found = await bar(page);
    expect(found.height).toBe(46);
    expect(found.lines).toBe(1);
  } finally {
    await page.close();
  }
}, 60_000);
