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
        'drawn given: [{"split":"orders.country"},2,"1.1","1.1"]',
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
    expect((await again).text()).toBe("drawn again: A click makes one choice");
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
