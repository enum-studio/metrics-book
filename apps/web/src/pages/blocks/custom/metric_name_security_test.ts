import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing makes a metric's name open what it means, in the page's own box:
// pointing shows the words under the name and nothing else; a press, a tap or
// Enter opens the page's card, with the way to the metric's page, the focus in
// it, and only on the reader's own press. A name that is no metric of the
// block is not made one, and a script's own events open nothing.
const NAMES = `
  document.body.innerHTML = '<p style="margin:0;padding:24px"><span id="a" style="display:inline-block">Sales</span> <span id="b">Nothing</span></p>';
  const made = [mb.metricName(document.getElementById("a"), "net_sales"), mb.metricName(document.getElementById("b"), "ops.nothing")];
  console.log("drawn made: " + JSON.stringify(made));
`;
const SCRIPTS: Record<string, string> = {
  names: NAMES,
  // Two names of one metric, far apart: a card at one swapped for the other's.
  swap: NAMES.replace(
    '<span id="b">Nothing</span>',
    '<span id="b" style="margin-left:240px">Sales again</span>',
  ).replace('"ops.nothing"', '"net_sales"'),
  // The same name made three times: one set of listeners, one press, one card.
  twice: NAMES.replace(
    "const made =",
    'mb.metricName(document.getElementById("a"), "net_sales"); mb.metricName(document.getElementById("a"), "net_sales"); const made =',
  ),
  // Listeners are counted: naming an element again adds none.
  twice_count: `
    document.body.innerHTML = '<p style="margin:0;padding:24px"><span id="a" style="display:inline-block">Sales</span></p>';
    const a = document.getElementById("a");
    let added = 0;
    const add = a.addEventListener.bind(a);
    a.addEventListener = (...args) => { added++; return add(...args); };
    mb.metricName(a, "net_sales");
    const once = added;
    mb.metricName(a, "net_sales");
    mb.metricName(a, "net_sales");
    console.log("drawn made: listeners " + once + " " + added);
  `,
  // A cell has a role of its own: refused; a span inside it is named and described.
  roles: `
    document.body.innerHTML = '<table><tr><th id="h"><span id="a">Sales</span></th></tr></table>';
    let refused = "no";
    try { mb.metricName(document.getElementById("h"), "net_sales"); } catch (error) { refused = error.name; }
    const made = mb.metricName(document.getElementById("a"), "net_sales");
    const span = document.getElementById("a");
    console.log("drawn made: " + refused + " " + made + " " + span.getAttribute("role") + " | " + span.getAttribute("aria-description") + " | " + document.getElementById("h").getAttribute("role"));
  `,
  // A press on the keyboard saves (a confirmation opens) and, in the same turn,
  // the script focuses the name: the words must not cover the dialog.
  saving: `
    document.body.innerHTML = '<p style="margin:0;padding:24px"><button id="s">Save</button> <span id="a">Sales</span></p>';
    mb.metricName(document.getElementById("a"), "net_sales");
    document.getElementById("s").addEventListener("click", () => {
      mb.action("save", { entity_key: "k", fields: { note: "x" } }).catch(() => {});
      document.getElementById("a").focus();
    });
    console.log("drawn made: saving");
  `,
  // A script's own events: untrusted, and no press.
  scripted: `${NAMES}
    setTimeout(() => {
      const a = document.getElementById("a");
      a.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
      a.click();
      a.focus();
      console.log("scripted done");
    }, 300);
  `,
  // The rows behind a number, on a press: two calls in one press open one.
  rows: `
    document.body.innerHTML = '<button id="r">Rows</button> <button id="days">Days</button> <button id="own">Own</button> <button id="long">Long</button> <button id="longvalue">LongValue</button>';
    const log = (value) => console.log("rows " + JSON.stringify(value));
    const run = (id, work) => document.getElementById(id).addEventListener("click", async () => {
      try { log([id, await work()]); } catch (error) { log([id, "failed", String(error && error.message)]); }
    });
    run("r", async () => {
      const first = mb.rows("net_sales", [{ field: "sales.country", value: "DK" }]);
      const second = mb.rows("net_sales", []).then(() => "opened", () => "refused");
      return [await first, await second];
    });
    run("days", () => mb.rows("net_sales", [], { from: "2026-01-02", to: "2026-01-03" }));
    run("own", () => mb.rows("net_sales", []));
    run("long", () => mb.rows("net_sales", [{ field: "x".repeat(257), value: "a" }]));
    run("longvalue", () => mb.rows("net_sales", [{ field: "sales.country", value: "y".repeat(301) }]));
    console.log("rows ready");
  `,
};
// A drawing that listens: a new answer redraws it in place.
SCRIPTS["listening"] = `${NAMES}
  mb.onData(() => { console.log("data"); });
`;
const LATER = `document.body.innerHTML = '<p id="later">Another drawing</p>'; console.log("drawn made: later");`;

type Variant = {
  script: keyof typeof SCRIPTS;
  /** What the block's page file said of itself. */
  inputs?: Record<string, unknown>;
  /** Whether the page can open rows. */
  rows?: boolean;
  /** The drawing stands in a modal dialog, as the large view does. */
  dialog?: boolean;
  /** A page that declares the action `save` with a confirmation. */
  declared?: boolean;
  /** Cards are not drawn: an export, a print, Present. */
  hintsOff?: boolean;
  /** Drawn for a stored preview. */
  preview?: boolean;
};

const route = (
  variant: Variant,
) => `<!doctype html><body><div id="root"></div><script type="module">
        import {createElement as h, useState} from "react";
        import {createRoot} from "react-dom/client";
        import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        import {RowsContext} from "/src/rows/open.ts";
        import {HintsDrawn} from "/src/pages/hint.tsx";
        import {PreviewIdentity} from "/src/pages/preview-context.ts";
        import {PageDefinition} from "/src/pages/definition-context.ts";
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {figuresOfDrawn} from "/src/pages/blocks/custom/metric-figures.ts";
        const drawn = {"sales.net_sales": {label: "Net sales", text: "Sales after returns.", tags: ["unit:money"], format: "#,##0", short_name: "Sales"}};
        const made = figuresOfDrawn(drawn, [{dataset: "sales", metric: "net_sales"}]);
        window.__rows = [];
        const scripts = ${JSON.stringify(SCRIPTS)};
        function Host() {
          const [script, setScript] = useState(scripts[${JSON.stringify(variant.script)}]);
          const [data, setData] = useState([]);
          window.__setScript = setScript;
          window.__setData = setData;
          const frame = h(CustomFrame, {
            script, data, datasets: {}, actions: ${variant.declared === true ? '["save"]' : "[]"},
            brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: ${JSON.stringify(variant.inputs ?? {})},
            filters: {input: {filters: []}, range: {start: "2026-12-01", end: "2026-12-31"}}, parameter: null, width: "full", theme: "light",
            figures: made,
          });
          const inside = ${JSON.stringify(variant.dialog === true)} ? h("dialog", {ref: (element) => { if (element && !element.open) element.showModal(); }, style: {width: "900px", height: "500px"}}, frame) : frame;
          const around = h(HintsDrawn.Provider, {value: ${JSON.stringify(variant.hintsOff !== true)}}, h(PreviewIdentity.Provider, {value: ${variant.preview === true ? '"person"' : "undefined"}}, inside));
          return ${JSON.stringify(variant.declared === true)} ? h(PageDefinition.Provider, {value: {title: "Page", actions: [{name: "save", label: "Save a note", confirm: true}]}}, around) : around;
        }
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(RowsContext.Provider, {value: ${variant.rows === true ? "(target) => { window.__rows.push(target); }" : "undefined"}}, h(Host))});
        createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
      </script>`;

it("opens a metric's words under a drawn name, a card on a press, never over a dialog, and under the name on a phone", async () => {
  let variant: Variant = { script: "names" };
  const vite = await startTestVite({
    name: "metric-name-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/api/v1/actions/save?")) {
          // The dialog asks what the save is on before it opens.
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ allowed: true, text: "", fields: [] }));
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
    const open = async (
      next: Variant,
      options: { phone?: boolean; ready?: string } = {},
    ) => {
      variant = next;
      const context = await browser?.newContext(
        options.phone === true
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
      page.on("console", (message) => {
        said.push(message.text());
      });
      page.on("pageerror", (error) => {
        said.push(`pageerror: ${error.message}`);
      });
      await page.goto(`${vite.origin}/pages/sales/overview`);
      const inner = page.frameLocator("iframe").frameLocator("iframe");
      await expect
        .poll(
          () =>
            said.find((line) => line.startsWith(options.ready ?? "drawn made")),
          { timeout: 30_000 },
        )
        .toBeDefined();
      return { page, said, inner, name: inner.locator("#a") };
    };
    // The page puts its stop before a drawing once it hears that the drawing has
    // a use for keys, a moment after the script has run. Tab counts as the
    // reader's way in only from there, so no Tab is pressed before it stands.
    const stopStands = (page: Page) =>
      expect
        .poll(async () => {
          const stops = await Promise.all(
            page
              .frames()
              .map((frame) =>
                frame.locator('[aria-label^="Drawing. Press Tab"]').count(),
              ),
          );
          return stops.reduce((all, one) => all + one, 0);
        })
        .toBe(1);
    const card = (page: Page) => page.locator(".hint-panel");
    const focused = (page: Page) =>
      page.evaluate(() =>
        document.activeElement?.getAttribute("data-explained"),
      );

    // A pointer: resting on the name shows the metric's governed name and first sentence.
    const desk = await open({ script: "names" });
    await expect
      .poll(() => desk.said.find((line) => line.startsWith("drawn made")))
      .toBe("drawn made: [true,false]");
    await desk.name.hover();
    const box = card(desk.page);
    await expect.poll(() => box.textContent()).toContain("Net sales");
    expect(await box.textContent()).toContain("Sales after returns.");
    await expect.poll(() => box.getAttribute("data-explained")).toBe("pointed");
    // Opened by pointing it lets the pointer through, so it offers no link
    // and takes no focus.
    expect(await box.locator("a").count()).toBe(0);
    expect(await focused(desk.page)).toBeNull();
    // It stands under the name and inside the drawing.
    const at = await box.boundingBox();
    const where = await desk.name.boundingBox();
    expect(at?.y ?? 0).toBeGreaterThanOrEqual(
      (where?.y ?? 0) + (where?.height ?? 0),
    );
    // A press opens the card: a dialog the page owns, with the focus in it and
    // the way to the metric's page.
    await desk.name.click();
    await desk.page.mouse.move(900, 600);
    await expect.poll(() => box.getAttribute("data-explained")).toBe("kept");
    expect(await box.getAttribute("role")).toBe("dialog");
    await expect.poll(() => focused(desk.page)).toBe("kept");
    const link = box.locator("a");
    await expect.poll(() => link.textContent()).toBe("Open the metric page");
    expect(await link.getAttribute("href")).toBe(
      "/catalog/metrics/sales/net_sales",
    );
    // Pressing the link: down, a pause, up. The card stays until it is taken.
    await desk.page.waitForTimeout(600);
    await link.hover();
    await desk.page.mouse.down();
    await desk.page.waitForTimeout(400);
    expect(await box.count()).toBe(1);
    await desk.page.mouse.up();
    await expect
      .poll(() => new URL(desk.page.url()).pathname)
      .toBe("/catalog/metrics/sales/net_sales");

    // A press elsewhere in the drawing closes it.
    const again = await open({ script: "names" });
    await again.name.click();
    await expect
      .poll(() => card(again.page).getAttribute("data-explained"))
      .toBe("kept");
    await again.inner.locator("#b").click();
    await expect.poll(() => card(again.page).count()).toBe(0);

    // The keyboard: Tab into the drawing shows the words, Enter opens the card
    // with the focus in it, Tab reaches the link, Escape goes back to the name.
    const keys = await open({ script: "names" });
    await stopStands(keys.page);
    for (let tab = 0; tab < 8; tab++) {
      await keys.page.keyboard.press("Tab");
      if (
        await keys.name.evaluate((el) => el.ownerDocument.activeElement === el)
      )
        break;
    }
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("pointed");
    await keys.page.keyboard.press("Enter");
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("kept");
    await expect.poll(() => focused(keys.page)).toBe("kept");
    await keys.page.keyboard.press("Tab");
    await expect
      .poll(() => keys.page.evaluate(() => document.activeElement?.className))
      .toBe("explained-open");
    await keys.page.keyboard.press("Escape");
    // The card is gone and the focus is back on the name, whose words show as
    // they do for the keyboard on it.
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("pointed");
    await expect
      .poll(() =>
        keys.name.evaluate((el) => el.ownerDocument.activeElement === el),
      )
      .toBe(true);

    // Enter again after Escape opens the card again: the reader is in the drawing.
    await keys.page.keyboard.press("Enter");
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("kept");
    await expect.poll(() => focused(keys.page)).toBe("kept");
    // Shift+Tab from the card's link leaves it, back to the name.
    await keys.page.keyboard.press("Tab");
    await expect
      .poll(() => keys.page.evaluate(() => document.activeElement?.className))
      .toBe("explained-open");
    await keys.page.keyboard.press("Shift+Tab");
    await expect
      .poll(() => keys.page.locator('[data-explained="kept"]').count())
      .toBe(0);
    await expect
      .poll(() =>
        keys.name.evaluate((el) => el.ownerDocument.activeElement === el),
      )
      .toBe(true);
    // Tab out of the card's last stop, then Enter once more.
    await keys.page.keyboard.press("Enter");
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("kept");
    await expect.poll(() => focused(keys.page)).toBe("kept");
    await keys.page.keyboard.press("Tab");
    await keys.page.keyboard.press("Tab");
    await expect
      .poll(() => keys.page.locator('[data-explained="kept"]').count())
      .toBe(0);
    await expect
      .poll(() =>
        keys.name.evaluate((el) => el.ownerDocument.activeElement === el),
      )
      .toBe(true);
    await keys.page.keyboard.press("Enter");
    await expect
      .poll(() => card(keys.page).getAttribute("data-explained"))
      .toBe("kept");

    // The same name made again and again is one name: one press, one card.
    const twice = await open({ script: "twice" });
    await twice.name.click();
    await expect
      .poll(() => card(twice.page).getAttribute("data-explained"))
      .toBe("kept");
    await twice.page.waitForTimeout(400);
    expect(await card(twice.page).count()).toBe(1);
    // And one set of listeners: naming it again binds nothing more.
    const counted = await open({ script: "twice_count" });
    const [once, added] = (
      counted.said.find((line) => line.includes("listeners")) ?? ""
    )
      .replace(/^.*listeners /, "")
      .split(" ")
      .map(Number);
    expect(once).toBeGreaterThan(0);
    expect(added).toBe(once);

    // The drawing starting again takes its card with it.
    await twice.page.evaluate((script) => {
      (window as unknown as { __setScript: (s: string) => void }).__setScript(
        script,
      );
    }, LATER);
    await expect.poll(() => card(twice.page).count()).toBe(0);

    // A new answer to a drawing that listens redraws it in place, and the card goes.
    const listening = await open({ script: "listening" });
    await listening.name.click();
    await expect
      .poll(() => card(listening.page).getAttribute("data-explained"))
      .toBe("kept");
    await listening.page.evaluate(() => {
      (window as unknown as { __setData: (d: unknown[]) => void }).__setData([
        1,
      ]);
    });
    await expect.poll(() => card(listening.page).count()).toBe(0);

    // No cards in a view with no reader: an export, a print, Present, a preview.
    for (const off of [{ hintsOff: true }, { preview: true }]) {
      const none = await open({ script: "names", ...off });
      await none.name.hover();
      await none.name.click();
      await none.page.waitForTimeout(600);
      expect(await card(none.page).count()).toBe(0);
    }

    // The words and the card never go over a dialog of the page's own, even
    // when it opens in the same turn as the script names the metric.
    const saving = await open(
      { script: "saving", declared: true },
      { ready: "drawn made: saving" },
    );
    await stopStands(saving.page);
    for (let tab = 0; tab < 8; tab++) {
      await saving.page.keyboard.press("Tab");
      if (
        await saving.inner
          .locator("#s")
          .evaluate((el) => el.ownerDocument.activeElement === el)
      )
        break;
    }
    await saving.page.keyboard.press("Enter");
    await expect
      .poll(() => saving.page.locator("dialog[open]").count())
      .toBe(1);
    await saving.page.waitForTimeout(600);
    expect(await card(saving.page).count()).toBe(0);
    // A dialog that is already open: pointing at a name shows nothing over it.
    const over = await open({ script: "names" });
    await over.page.evaluate(() => {
      const modal = document.createElement("dialog");
      document.body.append(modal);
      modal.show();
    });
    await over.name.hover();
    await over.page.waitForTimeout(600);
    expect(await card(over.page).count()).toBe(0);

    // The large view is a modal dialog that holds the drawing: the card is
    // drawn inside it, where it can be pressed.
    const large = await open({ script: "names", dialog: true });
    await large.name.click();
    await expect
      .poll(() => card(large.page).getAttribute("data-explained"))
      .toBe("kept");
    expect(
      await card(large.page).evaluate((el) => el.closest("dialog") !== null),
    ).toBe(true);
    await large.page.waitForTimeout(600);
    await card(large.page).locator("a").click();
    await expect
      .poll(() => new URL(large.page.url()).pathname)
      .toBe("/catalog/metrics/sales/net_sales");

    // A cell's role is its own: naming it is refused, and a span inside is named
    // and described for a screen reader.
    const roles = await open({ script: "roles" });
    expect(roles.said.find((line) => line.startsWith("drawn made"))).toBe(
      "drawn made: TypeError true button | Net sales: Sales after returns. | null",
    );

    // A card's link ignores a click made as the card opens, as a dialog's
    // Confirm does, and follows one a moment later.
    const early = await open({ script: "names" });
    await early.name.click();
    await early.page.waitForSelector('[data-explained="kept"] a');
    const first = await early.page.evaluate(() => {
      // A second press of a double click: a pointer's click has a count.
      const click = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 2,
      });
      document.querySelector(".hint-panel a")?.dispatchEvent(click);
      return click.defaultPrevented;
    });
    expect(first).toBe(true);
    await early.page.waitForTimeout(300);
    expect(new URL(early.page.url()).pathname).toBe("/pages/sales/overview");
    await early.page.waitForTimeout(500);
    await early.page.evaluate(() => {
      document.querySelector(".hint-panel a")?.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        }),
      );
    });
    await expect
      .poll(() => new URL(early.page.url()).pathname)
      .toBe("/catalog/metrics/sales/net_sales");

    // A card swapped for another while it stays open is held as a new one:
    // the second press of a double click on its link is no choice of the link.
    const swap = await open({ script: "swap" });
    await swap.name.click();
    await swap.page.waitForSelector('[data-explained="kept"] a');
    await swap.page.waitForTimeout(600);
    const leftBefore = await card(swap.page).evaluate(
      (el) => el.getBoundingClientRect().left,
    );
    await swap.inner.locator("#b").click();
    const swapped = await swap.page.evaluate(async (before) => {
      const panel = () => document.querySelector<HTMLElement>(".hint-panel");
      for (let tick = 0; tick < 20; tick++) {
        if (
          Math.abs((panel()?.getBoundingClientRect().left ?? before) - before) >
          20
        )
          break;
        await new Promise((done) => requestAnimationFrame(done));
      }
      const click = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 2,
      });
      document.querySelector(".hint-panel a")?.dispatchEvent(click);
      return click.defaultPrevented;
    }, leftBefore);
    expect(swapped).toBe(true);
    await swap.page.waitForTimeout(300);
    expect(new URL(swap.page.url()).pathname).toBe("/pages/sales/overview");

    // The keyboard is never held: Enter on the name, Tab, Enter at once opens
    // the link (Enter on a link is a click with no count).
    const fast = await open({ script: "names" });
    await stopStands(fast.page);
    for (let tries = 0; tries < 6; tries++) {
      await fast.page.keyboard.press("Tab");
      if (
        await fast.name.evaluate((el) => el.ownerDocument.activeElement === el)
      )
        break;
    }
    await fast.page.keyboard.press("Enter");
    await fast.page.waitForSelector('[data-explained="kept"]');
    await expect.poll(() => focused(fast.page)).toBe("kept");
    await fast.page.keyboard.press("Tab");
    await fast.page.keyboard.press("Enter");
    await expect
      .poll(() => new URL(fast.page.url()).pathname)
      .toBe("/catalog/metrics/sales/net_sales");

    // A dialog of the page's own (a save to confirm) closes a card that is
    // open, and a script's own events open nothing at all.
    const dialog = await open({ script: "names" });
    await dialog.name.click();
    await expect
      .poll(() => card(dialog.page).getAttribute("data-explained"))
      .toBe("kept");
    await dialog.page.evaluate(() => {
      const modal = document.createElement("dialog");
      document.body.append(modal);
      modal.showModal();
    });
    await expect.poll(() => card(dialog.page).count()).toBe(0);
    const scripted = await open(
      { script: "scripted" },
      { ready: "scripted done" },
    );
    await scripted.page.waitForTimeout(500);
    // A script's click opens no card; a script's focus may show the words, as
    // the keyboard's would, and never the card.
    expect(await scripted.page.locator('[data-explained="kept"]').count()).toBe(
      0,
    );
    expect(await scripted.page.locator(".hint-panel a").count()).toBe(0);

    // A phone: a tap opens the card under the name, as on a desk, not a sheet.
    const phone = await open({ script: "names" }, { phone: true });
    await phone.name.tap();
    const under = card(phone.page);
    await expect.poll(() => under.getAttribute("data-explained")).toBe("kept");
    expect(await under.getAttribute("data-sheet")).toBeNull();
    const shown = await under.boundingBox();
    const tapped = await phone.name.boundingBox();
    expect(shown?.y ?? 0).toBeGreaterThanOrEqual(
      (tapped?.y ?? 0) + (tapped?.height ?? 0) - 1,
    );
    expect((shown?.y ?? 0) + (shown?.height ?? 0)).toBeLessThan(500);

    // The rows behind a number open on a press, once for one press, for a
    // number the page can name exactly, and never otherwise.
    const rows = (page: Page) =>
      page.evaluate(
        () => (window as unknown as { __rows: unknown[] }).__rows.length,
      );
    const opened = await open(
      { script: "rows", rows: true },
      { ready: "rows ready" },
    );
    await opened.inner.locator("#r").click();
    await expect
      .poll(() => opened.said.join(" | "))
      .toContain('rows ["r",[true,"refused"]]');
    expect(await rows(opened.page)).toBe(1);
    const target = await opened.page.evaluate(
      () =>
        (
          window as unknown as {
            __rows: { range?: unknown; filters: unknown }[];
          }
        ).__rows[0],
    );
    expect(target).toMatchObject({
      dataset: "sales",
      metric: "net_sales",
      range: { start: "2026-12-01", end: "2026-12-31" },
    });
    // Rows of a drawing that sets its own days open only for days it names.
    const own = await open(
      {
        script: "rows",
        rows: true,
        inputs: { block: "custom", period: false },
      },
      { ready: "rows ready" },
    );
    await own.inner.locator("#own").click();
    await expect
      .poll(() => own.said.join(" | "))
      .toContain('rows ["own",false]');
    expect(await rows(own.page)).toBe(0);
    await own.inner.locator("#days").click();
    await expect
      .poll(() => own.said.join(" | "))
      .toContain('rows ["days",true]');
    expect(await rows(own.page)).toBe(1);
    // A field of 257 characters and a value of 301 are refused whole.
    await opened.inner.locator("#long").click();
    await expect
      .poll(() => opened.said.join(" | "))
      .toContain('rows ["long","failed"');
    await opened.inner.locator("#longvalue").click();
    await expect
      .poll(() => opened.said.join(" | "))
      .toContain('rows ["longvalue","failed"');
    expect(await rows(opened.page)).toBe(1);
    // A figure its page file limits is another number than the page's.
    const limited = await open(
      {
        script: "rows",
        rows: true,
        inputs: {
          block: "kpi_tiles",
          metrics: [
            {
              dataset: "sales",
              metric: "net_sales",
              where: { channel: ["web"] },
            },
          ],
        },
      },
      { ready: "rows ready" },
    );
    await limited.inner.locator("#own").click();
    await expect
      .poll(() => limited.said.join(" | "))
      .toContain('rows ["own",false]');
    expect(await rows(limited.page)).toBe(0);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 240_000);
