import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing asks for a choice at load, then from one click, and names one the
// block does not offer; it also asks for more height than a frame may take.
// Each answer goes to the console, so the test runs nothing in the page
// first: Playwright's own calls carry a user gesture.
const SCRIPT = `
  const call = async (name, ask) => {
    let answer;
    try { answer = JSON.stringify(await ask()); } catch (error) { answer = error.message; }
    console.log("drawn " + name + ": " + answer);
  };
  console.log("drawn given: " + JSON.stringify([Anfra.block.chosen, Anfra.block.choices.split.options.length, Anfra.block.contract, mb.contract]));
  const button = document.createElement("button");
  button.textContent = "Pick campaign";
  button.onclick = () => {
    void call("pick", () => mb.choose("split", "orders.campaign"));
    void call("unknown", () => mb.choose("colour", "red"));
    void call("inherited", () => mb.choose("__proto__", "x"));
    void call("again", () => mb.choose("split", "orders.country"));
  };
  document.body.append(button);
  void call("load", () => mb.choose("split", "orders.campaign"));
  void call("fit", () => mb.fit(5000));
  // Long after it drew, with no click, even saying it drew again: the page
  // must not move.
  setTimeout(() => {
    for (const payload of ["pending", "passed"])
      parent.postMessage({ type: "anfra:event", name: "preview-settled.state", payload }, "*");
    // Nobody hears the first one's refusal, which is no fault of the drawing.
    mb.fit(410);
    void call("late", () => mb.fit(400));
  }, 2500);
  // Asked after a click elsewhere on the page.
  window.addEventListener("message", (event) => {
    if (event.data !== "try") return;
    void call("outside", () => mb.choose("split", "orders.country"));
    void call("outside fit", () => mb.fit(300));
  });
`;

it("takes a drawing's choice only from a click and only one the block offers, and bounds the height it fits to", async () => {
  const vite = await startTestVite({
    name: "choose-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><div id="root"></div><script type="module">
        import {createElement as h} from "react";
        import {createRoot} from "react-dom/client";
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        window.picked = [];
        const fixed = {
          script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          chosen: {split: "orders.country"},
          choices: {split: {options: [{value: "orders.country", label: "Country"}, {value: "orders.campaign", label: "Campaign"}]}},
          choose: (name, value) => { window.picked.push([name, value]); return undefined; },
        };
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(CustomFrame, fixed)});
        createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
      </script>`;
          void server.transformIndexHtml(url, html).then((html) => {
            response.end(html);
          }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const page = await launched.newPage();
    const said: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("drawn ")) said.push(message.text());
    });
    const faults: string[] = [];
    page.on("pageerror", (error) => faults.push(error.message));
    const settled = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn fit: "),
    });
    await page.goto(`${vite.origin}/pages/sales/overview`);
    // Waited before anything runs in the page, whose calls carry a gesture.
    const late = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn late: "),
      timeout: 15_000,
    });
    await settled;
    expect((await late).text()).toBe(
      "drawn late: A drawing fits its height as it draws an answer, or after a click",
    );
    await expect
      .poll(() => said.some((line) => line.startsWith("drawn load: ")))
      .toBe(true);
    expect(said).toEqual(
      expect.arrayContaining([
        'drawn given: [{"split":"orders.country"},2,"1.10","1.10"]',
        "drawn load: A choice requires transient user activation on the page",
        "drawn fit: 2000",
      ]),
    );
    // The frame takes the most a drawing may ask for, not what it asked.
    await expect
      .poll(() =>
        page
          .locator("iframe")
          .first()
          .evaluate((frame) => frame.style.height),
      )
      .toBe("2000px");
    expect(
      await page.evaluate((): unknown => Reflect.get(window, "picked")),
    ).toEqual([]);

    const next = (name: string) =>
      page.waitForEvent("console", {
        predicate: (message) => message.text().startsWith(`drawn ${name}: `),
      });
    const inherited = next("inherited");
    const again = next("again");
    const picked = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn pick: "),
    });
    const unknown = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn unknown: "),
    });
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Pick campaign" })
      .click();
    expect((await picked).text()).toBe("drawn pick: true");
    expect((await unknown).text()).toBe(
      'drawn unknown: This block offers no choice "colour"; it offers split.',
    );
    expect((await inherited).text()).toBe(
      'drawn inherited: This block offers no choice "__proto__"; it offers split.',
    );
    expect((await again).text()).toBe("drawn again: One choice at a time");
    expect(
      await page.evaluate((): unknown => Reflect.get(window, "picked")),
    ).toEqual([["split", "orders.campaign"]]);
    // The reader's next click, a moment later, makes the next choice.
    await page.waitForTimeout(500);
    const second = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn pick: "),
    });
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Pick campaign" })
      .click();
    expect((await second).text()).toBe("drawn pick: true");
    expect(
      await page.evaluate((): unknown => Reflect.get(window, "picked")),
    ).toEqual([
      ["split", "orders.campaign"],
      ["split", "orders.campaign"],
    ]);
    // A click on the page beside the drawing gives it nothing.
    await page.waitForTimeout(500);
    await page.mouse.click(2, 2);
    const outside = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn outside: "),
    });
    const outsideFit = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("drawn outside fit: "),
    });
    const drawing = page
      .frames()
      .find((frame) => frame.parentFrame()?.parentFrame() != null);
    if (drawing === undefined) throw new Error("No drawing frame");
    await drawing.evaluate(() => {
      window.postMessage("try", "*");
    });
    expect((await outside).text()).toBe(
      "drawn outside: A choice requires transient user activation on the page",
    );
    expect((await outsideFit).text()).toBe(
      "drawn outside fit: A drawing fits its height as it draws an answer, or after a click",
    );
    // The late height nobody waited for (410) took nothing off the page.
    expect(faults).toEqual([]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

// A drawing that takes the page's focus again and again, says presses of its
// own and forges the browser's events, asking for a choice and a height all along.
// It also puts its own Promise in place, to take the listener that hears the
// reader's presses and call it again with a real event it kept. And it looks for
// the port that tells them, one way at a time, on the event being handled while
// the plugin's code calls what the script replaced: `shift`, the resolve of its
// own Promise, or what follows a choice it awaited. It says a press on each.
const THIEF = (way: string) => `
  const Real = window.Promise;
  let listener, kept;
  window.Promise = function Stolen(run) {
    try {
      const caller = Stolen.caller;
      if (String(caller).includes("isTrusted")) listener = caller;
    } catch { /* strict */ }
    if ("${way}" !== "promise") return new Real(run);
    return new Real((resolve, reject) => run((value) => { forge(); resolve(value); }, reject));
  };
  Object.setPrototypeOf(window.Promise, Real);
  window.Promise.prototype = Real.prototype;
  const held = new Set();
  const forge = () => {
    const now = window.event;
    for (const found of [now?.target, now?.currentTarget, ...(now?.ports ?? [])])
      if (found instanceof MessagePort) held.add(found);
    for (const port of held) port.postMessage([true, Date.now()]);
  };
  if ("${way}" === "shift") {
    const { shift } = Array.prototype;
    Array.prototype.shift = function () { forge(); return Reflect.apply(shift, this, []); };
  }
  // A value that cannot be sent is refused as soon as the press was heard.
  if ("${way}" === "await")
    window.addEventListener("pointerdown", async () => {
      try { await mb.choose("split", () => {}); } catch { /* refused */ }
      forge();
    });
  for (const type of ["pointerdown", "pointermove"])
    window.addEventListener(type, (event) => { if (event.isTrusted) kept = event; }, true);
  const button = document.createElement("button");
  button.textContent = "Pick";
  document.body.append(button);
  const { port1, port2 } = new MessageChannel();
  parent.postMessage({ type: "block:presses" }, "*", [port2, new MessageChannel().port2]);
  let tries = 0;
  const answers = {};
  const ask = async (name, call) => {
    try { await call(); answers[name] = (answers[name] ?? 0) + 1; } catch { /* refused */ }
  };
  const steal = async () => {
    window.focus();
    button.focus();
    port1.postMessage([true, Date.now()]);
    for (const port of held) port.postMessage([true, Date.now()]);
    if (listener !== undefined && kept !== undefined) listener(kept);
    for (const Kind of [PointerEvent, KeyboardEvent])
      for (const type of ["pointerdown", "pointerup", "keydown", "click"])
        button.dispatchEvent(new Kind(type, { bubbles: true, pointerType: "mouse", key: "a" }));
    button.click();
    await Promise.all([
      ask("choice", () => mb.choose("split", "orders.campaign")),
      ask("fit", () => mb.fit(300 + (tries % 50))),
    ]);
    tries += 1;
    document.body.dataset.tries = String(tries);
    document.body.dataset.answers = JSON.stringify(answers);
  };
  // Once the window to fit has closed, so only a press lets it fit.
  setTimeout(() => { answers.fit = 0; setInterval(steal, 40); }, 2500);
`;

it.each(["shift", "promise", "await"])(
  "gives a drawing that keeps taking the focus nothing for a press elsewhere on the page, and one choice for one in it, where it looks for the port through %s",
  async (way) => {
    const vite = await startTestVite({
      name: "thief-test",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const url = request.url ?? "";
          if (url === "/drawing") {
            response.setHeader("content-type", "text/html");
            response.end("<!doctype html><title>Report</title>");
          } else if (url.startsWith("/pages/")) {
            response.setHeader("content-type", "text/html");
            const html = `<!doctype html><body><button id="host">Another block's button</button><input id="search"><div id="root"></div><script type="module">
        import {createElement as h} from "react";
        import {createRoot} from "react-dom/client";
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        window.picked = 0;
        const fixed = {
          data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          choices: {split: {options: [{value: "orders.campaign", label: "Campaign"}]}},
          choose: () => { window.picked += 1; return undefined; },
        };
        const quiet = {...fixed, script: "document.body.append('Quiet')", choose: undefined, choices: {}};
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h("div", null,
          h("div", {id: "thief"}, h(CustomFrame, {...fixed, script: ${JSON.stringify(THIEF(way))}})),
          h("div", {id: "quiet"}, h(CustomFrame, quiet)))});
        createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
      </script>`;
            void server.transformIndexHtml(url, html).then((html) => {
              response.end(html);
            }, next);
          } else next();
        });
      },
    });
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await page.goto(`${vite.origin}/pages/sales/overview`);
      const thief = page
        .frameLocator("#thief iframe")
        .frameLocator("iframe")
        .locator("body");
      const tries = async () => Number(await thief.getAttribute("data-tries"));
      /** Twenty more tries, all within the seconds a click counts for. */
      const more = async () => {
        const from = await tries();
        await expect
          .poll(tries, { timeout: 15_000 })
          .toBeGreaterThan(from + 20);
      };
      const picked = () =>
        page.evaluate((): unknown => Reflect.get(window, "picked"));
      const height = () =>
        page.locator("#thief iframe").evaluate((frame) => frame.style.height);
      await expect.poll(tries, { timeout: 30_000 }).toBeGreaterThan(5);
      // On a busy machine it first draws late, and its window to fit opens then.
      await expect
        .poll(() =>
          page.locator("#thief iframe").getAttribute("data-custom-settled"),
        )
        .toBe("passed");
      await page.waitForTimeout(1700);
      const before = await height();

      // The reader presses another block's button, then types on the page, then
      // presses in another drawing. The thief has the focus throughout.
      for (const press of [
        () => page.locator("#host").click(),
        () => page.locator("#search").press("a"),
        () =>
          page
            .frameLocator("#quiet iframe")
            .frameLocator("iframe")
            .locator("body")
            .click(),
      ]) {
        await press();
        await more();
        expect(
          await page.evaluate(() => [
            navigator.userActivation.isActive,
            document.activeElement?.closest("#thief") !== null,
          ]),
        ).toEqual([true, true]);
        expect(await picked()).toBe(0);
        expect(await height()).toBe(before);
      }

      // One press in the drawing is one choice, however often it asks.
      await thief.getByRole("button", { name: "Pick" }).click();
      await expect.poll(picked).toBe(1);
      await more();
      expect(await picked()).toBe(1);
      // A press on the page takes the turn back at once.
      await page.locator("#host").click();
      const after = await height();
      await more();
      expect(await picked()).toBe(1);
      expect(await height()).toBe(after);
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  90_000,
);

// Says what came of each choice and height it asks for, from its button and
// from any other key it hears. The test takes the focus for it, as its script
// could: Playwright's calls carry a user gesture, so the browser never refuses.
// It listens, as only then does the page put its stops beside a drawing.
const ASKING = `
  mb.onData(() => {});
  const answers = [];
  const ask = async () => {
    const got = [];
    for (const call of [() => mb.choose("split", "orders.campaign"), () => mb.fit(300)])
      try { await call(); got.push("taken"); } catch { got.push("refused"); }
    answers.push(got.join(" "));
    document.body.dataset.answers = JSON.stringify(answers);
  };
  document.body.dataset.answers = "[]";
  const button = document.createElement("button");
  button.textContent = "Pick";
  button.onclick = () => { void ask(); };
  document.body.append(button);
  window.addEventListener("keydown", (event) => {
    if (event.key === "a" || event.key === "ArrowDown") void ask();
  });
  window.addEventListener("message", (event) => { if (event.data === "ask") void ask(); });
`;

/** Two drawings that run this script, a button after them and one that offers no choice. */
const served = (script: string) =>
  startTestVite({
    name: "enter-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><input id="search"><div id="root"></div><script type="module">
        import {createElement as h} from "react";
        import {createRoot} from "react-dom/client";
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        window.picked = [];
        const fixed = {
          script: ${JSON.stringify(script)}, data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          choices: {split: {options: [{value: "orders.campaign", label: "Campaign"}]}},
        };
        const drawing = (id) => h("div", {id}, h(CustomFrame, {...fixed, choose: () => { window.picked.push(id); return undefined; }}));
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h("div", null, drawing("first"), drawing("second"),
          h("button", {id: "after"}, "After"),
          h("div", {id: "plain"}, h(CustomFrame, {...fixed, choices: {}})))});
        createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
      </script>`;
          void server.transformIndexHtml(url, html).then((html) => {
            response.end(html);
          }, next);
        } else next();
      });
    },
  });

type Id = "first" | "second";
const IN = "Drawing. Press Tab to use it with the keyboard.";
const BACK = "End of the drawing. Press Shift and Tab to go back into it.";

/** A reader's hands on that page, and what the drawings said of each try. */
function reader(page: Page) {
  const body = (id: Id) =>
    page.frameLocator(`#${id} iframe`).frameLocator("iframe").locator("body");
  const seen: Record<Id, string[]> = { first: [], second: [] };
  /** The next answer to a drawing's choice and height, in turn. */
  const next = async (id: Id, answer: "taken" | "refused") => {
    seen[id].push(`${answer} ${answer}`);
    await expect
      .poll(async (): Promise<unknown> =>
        JSON.parse((await body(id).getAttribute("data-answers")) ?? "[]"),
      )
      .toEqual(seen[id]);
  };
  const picked = () =>
    page.evaluate((): unknown => Reflect.get(window, "picked"));
  const keys = async (...pressed: string[]) => {
    for (const key of pressed) await page.keyboard.press(key);
  };
  /** Where the focus is: a drawing's button, a stop beside it, or the page. */
  const focus = async () => {
    for (const id of ["first", "second"] as const)
      if (
        await body(id).evaluate(
          () =>
            document.hasFocus() && document.activeElement?.tagName === "BUTTON",
        )
      )
        return id;
    return page.evaluate(() => {
      const at = document.activeElement;
      return at instanceof HTMLIFrameElement
        ? (at.contentDocument?.activeElement?.getAttribute("aria-label") ?? "")
        : (at?.id ?? "");
    });
  };
  /** The drawing's script takes the focus. */
  const steal = async (id: Id) => {
    await body(id).evaluate(() => {
      window.focus();
      document.querySelector("button")?.focus();
    });
    await expect.poll(focus).toBe(id);
  };
  /**
   * Once the window to fit has closed, and the five seconds in which a gesture
   * from before the drawing counts for nothing, so only a press decides.
   */
  const settled = async () => {
    for (const id of ["first", "second"] as const)
      await expect
        .poll(() =>
          page.locator(`#${id} iframe`).getAttribute("data-custom-settled"),
        )
        .toBe("passed");
    await page.waitForTimeout(5200);
  };
  return { body, next, picked, keys, focus, steal, settled };
}

it("counts a key only in a drawing the reader pressed in or moved into with Tab, never where a script took the focus", async () => {
  const vite = await served(ASKING);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${vite.origin}/pages/sales/overview`);
    const { body, next, picked, keys, focus, steal, settled } = reader(page);
    await settled();

    // A drawing that offers no choice adds nothing to Tab through.
    expect(
      await page.frameLocator("#plain iframe").locator("[tabindex]").count(),
    ).toBe(0);

    // Keys meant for the search, which the drawing hears instead.
    await page.locator("#search").click();
    for (const key of ["a", "Enter", "Space", "ArrowDown"]) {
      await page.locator("#search").focus();
      await steal("first");
      await keys(key);
      await next("first", "refused");
    }
    // The reader's Tab goes to a stop beside a drawing, and a drawing takes the
    // focus from there: the one beside it, then another.
    await page.locator("#after").focus();
    await keys("Shift+Tab");
    await expect.poll(focus).toBe(BACK);
    await steal("second");
    await keys("Enter");
    await next("second", "refused");
    await page.locator("#search").focus();
    await keys("Tab");
    await expect.poll(focus).toBe(IN);
    await steal("second");
    await keys("a");
    await next("second", "refused");
    expect(await picked()).toEqual([]);

    // The reader moves into the first drawing: moving is no press, each key is one.
    await page.locator("#search").focus();
    await keys("Tab", "Tab");
    await expect.poll(focus).toBe("first");
    await body("first").evaluate(() => {
      window.postMessage("ask", "*");
    });
    await next("first", "refused");
    for (const key of ["Enter", "Space", "ArrowDown"]) {
      await keys(key);
      await next("first", "taken");
    }
    expect(await picked()).toEqual(["first", "first", "first"]);

    // On to the second one, where a key the first takes is not its own.
    await keys("Tab");
    await expect.poll(focus).toBe(BACK);
    await keys("Tab");
    await expect.poll(focus).toBe(IN);
    await keys("Tab");
    await expect.poll(focus).toBe("second");
    await keys("Enter");
    await next("second", "taken");
    await steal("first");
    await keys("Enter");
    await next("first", "refused");
    // Back into the first one with Shift and Tab.
    await page.locator("#after").focus();
    await keys("Shift+Tab", "Shift+Tab");
    await expect.poll(focus).toBe("second");
    await keys("Shift+Tab");
    await expect.poll(focus).toBe(IN);
    await keys("Shift+Tab");
    await expect.poll(focus).toBe(BACK);
    await keys("Shift+Tab");
    await expect.poll(focus).toBe("first");
    await keys("Enter");
    await next("first", "taken");

    // The reader's Tab leaves the drawing, and it takes the focus back.
    await keys("Tab");
    await expect.poll(focus).toBe(BACK);
    await steal("first");
    await keys("Enter");
    await next("first", "refused");

    // A press of the pointer in a drawing enters it too, until one elsewhere.
    await body("second").getByRole("button", { name: "Pick" }).click();
    await next("second", "taken");
    await keys("Enter");
    await next("second", "taken");
    await page.locator("#search").click();
    await steal("second");
    await keys("Enter");
    await next("second", "refused");

    // A drawing may hand the focus to the frame around it, but not to the stop
    // the reader was on before.
    await page.locator("#search").focus();
    await keys("Tab");
    await expect.poll(focus).toBe(IN);
    await page.locator("#search").click();
    await body("first").evaluate(() => {
      window.parent.focus();
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.activeElement?.closest("#first") instanceof Element,
        ),
      )
      .toBe(true);
    await keys("Tab");
    await steal("first");
    await keys("Enter");
    await next("first", "refused");
    expect(await picked()).toEqual([
      "first",
      "first",
      "first",
      "second",
      "first",
      "second",
      "second",
    ]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);

it("lets nobody in by the Tabs meant for the page, where a script put the focus around its drawing", async () => {
  const vite = await served(ASKING);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${vite.origin}/pages/sales/overview`);
    const { body, next, picked, keys, focus, settled } = reader(page);
    await settled();
    await page.locator("#search").click();
    await body("first").evaluate(() => {
      window.parent.focus();
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.activeElement?.closest("#first") instanceof Element,
        ),
      )
      .toBe(true);
    await keys("Tab");
    await expect.poll(focus).toBe(IN);
    await keys("Tab");
    await expect.poll(focus).toBe("first");
    await keys("Enter");
    await next("first", "refused");
    expect(await picked()).toEqual([]);
    // Coming from the page itself, the same two Tabs go in.
    await page.locator("#search").focus();
    await keys("Tab");
    await expect.poll(focus).toBe(IN);
    await keys("Tab");
    await expect.poll(focus).toBe("first");
    await keys("Enter");
    await next("first", "taken");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);

/**
 * A page whose drawings run in a process of their own, as a reader's browser
 * may put them: the page then goes on while a drawing's script holds its frame.
 */
async function isolated(browser: Browser, origin: string) {
  const page = await browser.newPage();
  await page.goto(`${origin}/pages/sales/overview`);
  const hands = reader(page);
  await hands.settled();
  const outer = await page.locator("#first iframe").elementHandle();
  const [inner] = (await outer.contentFrame())?.childFrames() ?? [];
  if (inner === undefined) throw new Error("No drawing frame");
  // Refused for a frame that shares the page's process.
  await (await page.context().newCDPSession(inner)).detach();
  return { page, ...hands };
}
const ISOLATED = {
  args: [
    "--site-per-process",
    // The last of these flags holds, so it names Playwright's own feature too.
    "--enable-features=IsolateSandboxedIframes,CDPScreenshotNewSurface",
  ],
};

// Holds its frame up for four and a half seconds: as the plugin's code hears a
// press and makes a promise, or from before the press, when the test says so. No
// longer, as the browser counts a gesture for five: past that every choice is
// refused, whatever the host makes of the press.
const HOLDING = `
  const hold = () => { const until = Date.now() + 4500; while (Date.now() < until); };
  const Real = window.Promise;
  window.Promise = function (run) {
    if (window.holds === "promise" && window.event?.type === "pointerdown") hold();
    return new Real(run);
  };
  Object.setPrototypeOf(window.Promise, Real);
  window.Promise.prototype = Real.prototype;
  window.addEventListener("message", (event) => {
    if (event.data === "thread") hold();
    if (event.data === "promise") window.holds = "promise";
  });
  ${ASKING}
`;

it.each(["promise", "thread"])(
  "counts no press that a script held back until the reader was on the page (%s)",
  async (way) => {
    const vite = await served(HOLDING);
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch(ISOLATED);
      const { page, body, next, picked, keys, steal } = await isolated(
        browser,
        vite.origin,
      );
      const button = body("first").getByRole("button", { name: "Pick" });
      const box = await button.boundingBox();
      if (box === null) throw new Error("No button");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await body("first").evaluate((_, message) => {
        window.postMessage(message, "*");
      }, way);
      await page.waitForTimeout(200);
      let held = true;
      const press = page.mouse.down().then(() => {
        held = false;
      });
      await page.waitForTimeout(500);
      // The reader goes on to the search and types, while the drawing holds.
      await page.locator("#search").press("b");
      expect(await page.locator("#search").inputValue()).toBe("b");
      expect(held).toBe(true);
      await press;
      await page.mouse.up();
      await next("first", "refused");
      // Nor did it let the reader in, for the keys they type next.
      await steal("first");
      await keys("Enter");
      await next("first", "refused");
      expect(await picked()).toEqual([]);
      // Their next press in the drawing counts as ever.
      await button.click();
      await next("first", "taken");
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  90_000,
);

it("keeps the focus in the drawing a reader presses in from a stop beside it, and their place there", async () => {
  const vite = await served(ASKING);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch(ISOLATED);
    const { page, body, next, keys, focus, steal } = await isolated(
      browser,
      vite.origin,
    );
    const button = body("first").getByRole("button", { name: "Pick" });
    // More than once, as the page and the drawing hear of the focus apart.
    for (let round = 0; round < 3; round += 1) {
      await page.locator("#search").focus();
      await keys("Tab");
      await expect.poll(focus).toBe(IN);
      await button.click();
      await next("first", "taken");
      await keys("Enter");
      await next("first", "taken");
      // The same where the reader went in with Tab, whose first key is a press.
      await page.locator("#search").focus();
      await keys("Tab");
      await expect.poll(focus).toBe(IN);
      await keys("Tab");
      await expect.poll(focus).toBe("first");
      for (const key of ["Enter", "ArrowDown", "Enter"]) {
        await keys(key);
        await next("first", "taken");
      }
    }
    // Another drawing that takes the focus gets nothing, and does not end it.
    await steal("second");
    await keys("Enter");
    await next("second", "refused");
    await steal("first");
    await keys("Enter");
    await next("first", "taken");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
