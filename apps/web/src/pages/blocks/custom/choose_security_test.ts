import { chromium, type Browser } from "@playwright/test";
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
        createRoot(document.getElementById("root")).render(h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})})));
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
        'drawn given: [{"split":"orders.country"},2,"1.2","1.2"]',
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
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

// A drawing that takes the page's focus again and again, says presses of its
// own and forges the browser's events, asking for a choice and a height all along.
// It also puts its own Promise in place, to take the listener that hears the
// reader's presses and call it again with a real event it kept.
const THIEF = `
  const Real = window.Promise;
  let listener, kept;
  window.Promise = function Stolen(run) {
    try {
      const caller = Stolen.caller;
      if (String(caller).includes("isTrusted")) listener = caller;
    } catch { /* strict */ }
    return new Real(run);
  };
  Object.setPrototypeOf(window.Promise, Real);
  window.Promise.prototype = Real.prototype;
  for (const type of ["pointerdown", "pointermove"])
    window.addEventListener(type, (event) => { if (event.isTrusted) kept = event; }, true);
  const button = document.createElement("button");
  button.textContent = "Pick";
  document.body.append(button);
  const { port1, port2 } = new MessageChannel();
  parent.postMessage({ type: "block:presses" }, "*", [port2]);
  let tries = 0;
  const answers = {};
  const ask = async (name, call) => {
    try { await call(); answers[name] = (answers[name] ?? 0) + 1; } catch { /* refused */ }
  };
  const steal = async () => {
    window.focus();
    button.focus();
    port1.postMessage(true);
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

it("gives a drawing that keeps taking the focus nothing for a press elsewhere on the page, and one choice for one in it", async () => {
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
          h("div", {id: "thief"}, h(CustomFrame, {...fixed, script: ${JSON.stringify(THIEF)}})),
          h("div", {id: "quiet"}, h(CustomFrame, quiet)))});
        createRoot(document.getElementById("root")).render(h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})})));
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
      await expect.poll(tries, { timeout: 15_000 }).toBeGreaterThan(from + 20);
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
}, 90_000);
