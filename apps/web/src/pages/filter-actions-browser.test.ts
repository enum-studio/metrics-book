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
// `?hide=` hides from the first draw on.
const path = "/filter-actions-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  const look = sampleLook();
  const html = (
    hide: string,
  ) => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${look}<style>${hide} { display: none !important }</style></head>
<body><div id="root"></div><script type="module" src="/src/pages/filter-chips.fixture.tsx"></script></body></html>`;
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
        void server.transformIndexHtml(path, html(hide)).then((page) => {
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
  }: { hide?: string; exporting?: (route: Route) => void } = {},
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
  await page.goto(`${vite.origin}${path}?theme=light&row=plain${hidden}`);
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
    // Every point from the buttons' left edge to the window's is theirs.
    const through: number[] = [];
    for (let x = box.left + 1; x < innerWidth; x += 4)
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
      hide: `.page-filters > [data-mb-chip] ~ [data-mb-chip], ${ALONE}`,
    },
    { width, chips: "no", hide: `.page-filters > [data-mb-chip], ${ALONE}` },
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

// From 1024 the row holds Save too, ahead of the alert.
it.each([
  [640, "Set up alert"],
  [800, "Set up alert"],
  [1280, "Save"],
] as const)(
  "closes the sheet when the window grows to %i",
  async (width, first) => {
    const page = await open(375);
    try {
      await addButtons(page);
      await page.getByRole("button", { name: "More actions" }).click();
      await page.setViewportSize({ width, height: 800 });
      await expect.poll(() => page.locator("dialog[open]").count()).toBe(0);
      await settled(page);
      expect(await focused(page)).toBe(first);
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
