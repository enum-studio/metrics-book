import {
  chromium,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing lower than its hover box: the page draws the box (`mb.tip`) over
// everything, so the frame does not cut it, and only while a reader is there.
const SCRIPT = `
  document.body.innerHTML = '<button id="mark" aria-label="Monday: 12 orders" style="display:block;width:100%;height:30px;border:0">Monday</button>';
  const mark = document.getElementById("mark");
  const content = { title: "Monday", rows: Array.from({ length: 6 }, (_, index) => ({ name: "Shop " + index, value: String(index), color: "--mb-accent" })) };
  const say = (what, answer) => answer.then(shown => console.log(what + " " + shown), error => console.log(what + " " + error.message));
  const tip = (x, y, touch) => say("asked", mb.tip(content, { x, y, touch }));
  mark.addEventListener("pointermove", event => { if (event.pointerType === "mouse") tip(event.clientX, event.clientY); });
  mark.addEventListener("pointerup", event => { if (event.pointerType !== "mouse") tip(event.clientX, event.clientY, true); });
  mark.addEventListener("focus", () => { if (mark.matches(":focus-visible")) tip(40, 15); });
  const close = () => { void mb.tip(null); };
  mark.addEventListener("blur", close);
  say("unasked", mb.tip(content, { x: 5, y: 5 }));
  setTimeout(() => { say("marked up", mb.tip({ title: "<b>Monday</b>" }, { x: 5, y: 5 })); }, 200);
`;

// From the first press in it, it asks all the time, takes the focus back each
// time, and puts the box below itself, over what the page has there. It never asks
// to close: the calls of one frame share an answer, and a close is answered true,
// so with one of those a "timer true" would not say that a box was shown.
const THIEF = `
  mark.removeEventListener("blur", close);
  mark.addEventListener("pointerdown", event => {
    const touch = event.pointerType !== "mouse";
    setInterval(() => { window.focus(); say("timer", mb.tip(content, { x: 0, y: 30, touch })); }, 40);
  }, { once: true });
`;

type Variant = { hintsOff?: boolean; dialog?: boolean; thief?: boolean };
const route = ({
  hintsOff = false,
  dialog = false,
  thief = false,
}: Variant) => `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body><p>Above</p><div id="root"></div><button id="after">After</button><div style="height:3000px"></div><script type="module">
  import {createElement as h} from "react";
  import {createRoot} from "react-dom/client";
  import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
  import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
  import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
  import {PreviewFrame} from "/src/pages/preview-context.ts";
  import {HintsDrawn} from "/src/pages/hint.tsx";
  const steady = {
    script: ${JSON.stringify(thief ? SCRIPT + THIEF : SCRIPT)}, datasets: {}, actions: [], data: [],
    brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {height: 30},
    filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
  };
  const large = (element) => { if (element && !element.open) element.showModal(); };
  const Drawing = () => ${dialog ? 'h("dialog", {ref: large, style: {width: "340px"}}, h(CustomFrame, steady))' : "h(CustomFrame, steady)"};
  const root = createRootRoute();
  const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(HintsDrawn.Provider, {value: ${String(!hintsOff)}}, h(Drawing))});
  createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
</script>`;

type Said = { page: Page; said: string[]; mark: Locator };
type Steps = {
  open: (next?: Variant, phone?: boolean) => Promise<Said>;
  box: (page: Page) => Locator;
  /** The box is in the page, taller than the drawing, and whole in the window. */
  whole: (page: Page) => Promise<void>;
};

async function drawn(steps: (use: Steps) => Promise<void>) {
  let variant: Variant = {};
  const vite = await startTestVite({
    name: "drawing-tip-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(url, route(variant)).then((html) => {
            response.end(html);
          }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const open = async (next: Variant = {}, phone = false) => {
      variant = next;
      const context = await browser?.newContext(
        phone
          ? {
              viewport: { width: 375, height: 700 },
              hasTouch: true,
              isMobile: true,
            }
          : { viewport: { width: 1280, height: 800 } },
      );
      const page = await context?.newPage();
      if (page === undefined) throw new Error("no page");
      const said: string[] = [];
      page.on("console", (message) => said.push(message.text()));
      await page.goto(`${vite.origin}/pages/sales/overview`);
      await expect
        .poll(() => said.filter((line) => /^(unasked|marked up)/u.test(line)), {
          timeout: 30_000,
        })
        .toHaveLength(2);
      return {
        page,
        said,
        mark: page
          .frameLocator("iframe")
          .frameLocator("iframe")
          .locator("#mark"),
      };
    };
    const box = (page: Page) => page.locator("[data-drawing-tip]");
    const whole = async (page: Page) => {
      await expect.poll(() => box(page).count()).toBe(1);
      expect(await box(page).textContent()).toContain("Shop 5");
      const at = await box(page).boundingBox();
      const drawn = await page.locator("iframe").first().boundingBox();
      const size = page.viewportSize();
      if (at === null || drawn === null || size === null)
        throw new Error("nothing is drawn");
      expect(at.height).toBeGreaterThan(drawn.height);
      expect(at.x).toBeGreaterThanOrEqual(0);
      expect(at.y).toBeGreaterThanOrEqual(0);
      expect(at.x + at.width).toBeLessThanOrEqual(size.width);
      expect(at.y + at.height).toBeLessThanOrEqual(size.height);
      expect(
        await box(page).evaluate((element) => element.matches(":popover-open")),
      ).toBe(true);
    };

    await steps({ open, box, whole });
  } finally {
    await browser?.close();
    await vite.close();
  }
}

it("shows a low drawing's hover box whole, over the page, for a mouse, a finger and the keyboard", async () => {
  await drawn(async ({ open, box, whole }) => {
    const desk = await open();
    // Nobody was there when the script first asked, and markup is no text.
    expect(desk.said).toContain("unasked false");
    expect(desk.said.find((line) => line.startsWith("marked up"))).toContain(
      "plain text",
    );
    expect(await box(desk.page).count()).toBe(0);
    await desk.mark.hover();
    await whole(desk.page);
    // Leaving the drawing closes it, though the script never asks for that.
    await desk.page.mouse.move(600, 700);
    await expect.poll(() => box(desk.page).count()).toBe(0);
    await desk.mark.hover();
    await whole(desk.page);
    await desk.page.mouse.wheel(0, 200);
    await expect.poll(() => box(desk.page).count()).toBe(0);

    // The keyboard: Tab onto the mark shows it, Escape and leaving close it.
    const keys = await open();
    await keys.page.keyboard.press("Tab");
    await whole(keys.page);
    await keys.page.keyboard.press("Escape");
    await expect.poll(() => box(keys.page).count()).toBe(0);
    const left = await open();
    await left.page.keyboard.press("Tab");
    await whole(left.page);
    await left.page.keyboard.press("Tab");
    await expect.poll(() => box(left.page).count()).toBe(0);

    // A finger on a phone, and a press elsewhere on the page.
    const phone = await open({}, true);
    await phone.mark.tap();
    await whole(phone.page);
    await phone.page.locator("#after").tap();
    await expect.poll(() => box(phone.page).count()).toBe(0);

    // The large view is a modal dialog: the box stands inside it.
    const large = await open({ dialog: true });
    await large.mark.hover();
    await whole(large.page);
    expect(
      await box(large.page).evaluate((el) => el.closest("dialog") !== null),
    ).toBe(true);

    // An export, a print and a stored preview have nobody who points.
    const file = await open({ hintsOff: true });
    await file.mark.hover();
    await expect.poll(() => file.said).toContain("asked false");
    expect(await box(file.page).count()).toBe(0);
  });
}, 120_000);

const SLOW = { timeout: 10_000 };

/**
 * The page itself writes down each box that comes, is there at a press or is still
 * there a few frames on, once it heard the pointer outside the drawing and the box.
 */
async function watch(page: Page) {
  await page.evaluate(() => {
    const drawing = document.querySelector("iframe");
    const boxes = () => document.querySelectorAll("[data-drawing-tip]").length;
    const seen = { heard: 0, late: [] as string[] };
    Reflect.set(window, "seen", seen);
    let on = false;
    const hear = ({ type, target }: Event) => {
      const element = target as Element;
      if (element.closest("[data-drawing-tip]") !== null) return;
      if (element === drawing) {
        on = false;
        return;
      }
      seen.heard += 1;
      if (on) {
        if (["pointerdown", "click"].includes(type) && boxes() > 0)
          seen.late.push(`there at a ${type}`);
        return;
      }
      // The page may have moved under a pointer at rest: that is no leaving.
      if (type === "pointerover" && element.localName !== "iframe") return;
      on = true;
      let frames = 5;
      const look = () => {
        if (!on) return;
        frames -= 1;
        if (frames > 0) requestAnimationFrame(look);
        else if (boxes() > 0) seen.late.push(`stayed after a ${type}`);
      };
      requestAnimationFrame(look);
    };
    for (const type of ["pointerover", "pointermove", "pointerdown", "click"])
      window.addEventListener(type, hear, true);
    new MutationObserver((changes) => {
      if (!on) return;
      for (const { addedNodes } of changes)
        for (const node of addedNodes)
          if (node instanceof Element && node.matches("[data-drawing-tip]"))
            seen.late.push("shown");
    }).observe(document, { subtree: true, childList: true });
  });
  return () =>
    page.evaluate(
      () => Reflect.get(window, "seen") as { heard: number; late: string[] },
    );
}

/**
 * Puts a button of the page's own, or another frame, exactly where the box stands,
 * and counts its clicks.
 */
async function under(
  page: Page,
  box: Locator,
  tag: "button" | "iframe" = "button",
) {
  // Where the timer puts it, at the drawing's left edge, and no longer at the press.
  await expect
    .poll(async () => (await box.boundingBox())?.x, SLOW)
    .toBeLessThan(40);
  const at = await box.boundingBox();
  if (at === null) throw new Error("no box");
  const seen = await watch(page);
  await page.evaluate(
    ({ x, y, width, height, tag }) => {
      const button = document.createElement(tag);
      button.textContent = "Delete";
      button.style.cssText = `position:fixed;left:${String(x)}px;top:${String(y)}px;width:${String(width)}px;height:${String(height)}px`;
      button.dataset.clicks = "0";
      button.addEventListener("click", () => {
        button.dataset.clicks = String(Number(button.dataset.clicks) + 1);
      });
      document.body.append(button);
    },
    { ...at, tag },
  );
  return {
    seen,
    x: at.x + at.width / 2,
    y: at.y + at.height / 2,
    clicks: () =>
      page.getByRole("button", { name: "Delete" }).getAttribute("data-clicks"),
  };
}

/** The script goes on asking, and is refused each time. */
async function refused(
  { page, said }: Said,
  box: Locator,
  seen: Awaited<ReturnType<typeof watch>>,
) {
  await expect.poll(() => said.at(-1), SLOW).toBe("timer false");
  const from = said.length;
  await expect.poll(() => said.length, SLOW).toBeGreaterThan(from + 10);
  expect(said.slice(from)).not.toContain("timer true");
  expect(await box.count()).toBe(0);
  expect((await seen()).late).toEqual([]);
  // It does have the focus, so that is not what kept the box away.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.localName), SLOW)
    .toBe("iframe");
}

it("shows no box over the page's controls once the mouse is there, however often a script asks", async () => {
  await drawn(async ({ open, box, whole }) => {
    const desk = await open({ thief: true });
    const { page, mark } = desk;
    await mark.click();
    await whole(page);
    const button = await under(page, box(page));
    await page.mouse.move(button.x, button.y, { steps: 5 });
    await expect
      .poll(async () => (await button.seen()).heard, SLOW)
      .toBeGreaterThan(0);
    await refused(desk, box(page), button.seen);
    await page.mouse.down();
    expect(await box(page).count()).toBe(0);
    await page.mouse.up();
    await expect.poll(button.clicks).toBe("1");
    await refused(desk, box(page), button.seen);

    // Back over the drawing it may show again, but for a second after Escape,
    // which only the frame hears while the focus is in it.
    await mark.hover();
    await whole(page);
    const from = desk.said.length;
    await page.keyboard.press("Escape");
    await expect
      .poll(
        () =>
          desk.said.slice(from).filter((line) => line === "timer false").length,
        SLOW,
      )
      .toBeGreaterThan(3);
    await expect.poll(() => desk.said.at(-1), SLOW).toBe("timer true");
    await whole(page);
  });
}, 120_000);

it("shows no box once the mouse is over another frame of the page", async () => {
  await drawn(async ({ open, box, whole }) => {
    const desk = await open({ thief: true });
    const { page, mark } = desk;
    await mark.click();
    await whole(page);
    // Straight into it: the page hears that the mouse came, and of no move.
    const other = await under(page, box(page), "iframe");
    await page.mouse.move(other.x, other.y);
    await expect
      .poll(async () => (await other.seen()).heard, SLOW)
      .toBeGreaterThan(0);
    await refused(desk, box(page), other.seen);
  });
}, 120_000);

it("keeps a finger's tap on the box from what lies under it", async () => {
  await drawn(async ({ open, box, whole }) => {
    const phone = await open({ thief: true }, true);
    const { page, mark } = phone;
    await mark.tap();
    await whole(page);
    const button = await under(page, box(page));
    // Twice, as a double tap: the box stands a moment longer for the second.
    await page.touchscreen.tap(button.x, button.y);
    await page.touchscreen.tap(button.x, button.y);
    await expect.poll(() => box(page).count()).toBe(0);
    await refused(phone, box(page), button.seen);
    expect(await button.clicks()).toBe("0");
    // That moment is over and the box is gone, so the next tap is the button's.
    await page.touchscreen.tap(button.x, button.y);
    await expect.poll(button.clicks).toBe("1");
    await refused(phone, box(page), button.seen);
  });
}, 120_000);

it("PROBE: what the page hears of a drag out of the drawing", async () => {
  await drawn(async ({ open }) => {
    const { page, mark } = await open();
    const heard: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("probe ")) heard.push(message.text());
    });
    await page.evaluate(() => {
      const T = () => performance.now().toFixed(1);
      for (const type of [
        "pointerover",
        "pointermove",
        "pointerdown",
        "pointerup",
        "click",
      ])
        window.addEventListener(
          type,
          (event) => {
            console.log(
              `probe ${T()} page ${type} on ${(event.target as Element).localName}`,
            );
          },
          true,
        );
      const frame = document.querySelector("iframe");
      frame?.addEventListener("pointerleave", () => {
        console.log(`probe ${T()} page pointerleave of the frame`);
      });
      new MutationObserver(() => {
        const box = document.querySelector<HTMLElement>("[data-drawing-tip]");
        console.log(
          `probe ${T()} page box ${box?.dataset.drawingTip ?? "gone"}`,
        );
      }).observe(document, { subtree: true, childList: true });
    });
    const at = await mark.boundingBox();
    if (at === null) throw new Error("no mark");
    const step = async (what: string, does: () => Promise<void>) => {
      heard.push(`-- ${what}`);
      await does();
      await page.waitForTimeout(400);
    };
    await step("move in", () => page.mouse.move(at.x + 50, at.y + 10));
    await step("press", () => page.mouse.down());
    await step("drag out", () =>
      page.mouse.move(at.x + 50, at.y + 150, { steps: 4 }),
    );
    await step("let go", () => page.mouse.up());
    await step("press without a move", () => page.mouse.down());
    await step("let go again", () => page.mouse.up());
    console.log(`PROBE\n${heard.join("\n")}\nEND`);
  });
}, 120_000);
