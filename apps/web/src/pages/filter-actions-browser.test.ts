// @vitest-environment node
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

// The buttons at the right edge of a phone's filter strip (filter-bar.tsx,
// StripEnd), on the page filter-chips.fixture.tsx draws. Its box holds two,
// alert and export: one is left by hiding the alert, four by adding two.
const path = "/filter-actions-test";

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/filter-chips.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "filter-actions-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (new URL(request.url ?? "/", "http://localhost").pathname !== path) {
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

async function open(width: number): Promise<Page> {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    reducedMotion: "reduce",
  });
  await page.goto(`${vite.origin}${path}?theme=light&row=plain`);
  await page.locator('[data-mb-chip="dimension"]').nth(1).waitFor();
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
    names.push(
      await page.evaluate(() => {
        const at = document.activeElement;
        return (
          at?.getAttribute("aria-label") ?? at?.textContent.trim() ?? "nothing"
        );
      }),
    );
  }
  return names;
}

const THIRD = `<button type="button" class="mb-button"><span class="button-words">Third</span></button><button type="button" class="mb-button"><span class="button-words">Fourth</span></button>`;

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
    const page = await open(width);
    try {
      if (buttons === "one")
        await page.addStyleTag({
          content: "[data-metric-alert-action] { display: none }",
        });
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

it("draws no box of its own for the buttons from 640", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({ viewport: { width: 768, height: 900 } });
  try {
    await page.goto(`${vite.origin}${path}?theme=light&row=plain`);
    await page.locator(".filter-actions [data-export-menu]").waitFor();
    expect(await page.locator("[data-strip-end]").count()).toBe(0);
  } finally {
    await page.close();
  }
}, 60_000);
