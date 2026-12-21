import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing that listens with mb.onData draws a new answer in the same
// document; one that does not starts again and still shows it.
const LISTENS = `
  window.started = (window.started ?? 0) + 1;
  const draw = (block) => { document.body.dataset.drawn = JSON.stringify([block.data.n, block.chosen.split, block.pending, block.filters.input.conditions.length, mb.format(0.5, "rate")]); };
  draw(Anfra.block);
  mb.onData(draw);
`;
const DOES_NOT = `
  document.body.dataset.drawn = JSON.stringify([Anfra.block.data.n, Anfra.block.chosen.split, Anfra.block.pending, Anfra.block.filters.input.conditions.length, mb.format(0.5, "rate")]);
`;

const fixture = (
  script: string,
) => `<!doctype html><body><div id="root"></div><script type="module">
  import {createElement as h, useState} from "react";
  import {createRoot} from "react-dom/client";
  import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
  import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
  import {PreviewFrame} from "/src/pages/preview-context.ts";
  const choices = {split: {options: [{value: "a", label: "A"}, {value: "b", label: "B"}]}};
  // Steady as the table holds them: a new function or object would start the
  // frame again, which is what this test tells apart.
  const steady = {
    script: ${JSON.stringify(script)}, datasets: {}, actions: [],
    brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
    parameter: null, width: "full", theme: "light",
    choices, choose: () => undefined,
  };
  function Drawn() {
    const [state, set] = useState({n: 1, split: "a", pending: false, conditions: [], figures: {formats: {}, meanings: {}}});
    window.next = (change) => set((before) => ({...before, ...change}));
    return h(CustomFrame, {...steady, data: {n: state.n}, chosen: {split: state.split}, pending: state.pending, figures: state.figures, filters: {input: {conditions: state.conditions}}});
  }
  const root = createRootRoute();
  const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: Drawn});
  createRoot(document.getElementById("root")).render(h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})})));
</script>`;

/** Gives the block a new answer or choice, as a read or a click would. */
async function next(page: Page, change: Record<string, unknown>) {
  await page.evaluate((given) => {
    (Reflect.get(window, "next") as (change: unknown) => void)(given);
  }, change);
}

async function drawn(page: Page) {
  return page
    .frameLocator("iframe")
    .frameLocator("iframe")
    .locator("body")
    .getAttribute("data-drawn");
}

it("draws a new answer in place for a drawing that listens, and starts again for one that does not", async () => {
  const vite = await startTestVite({
    name: "stream-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          const html = fixture(url.includes("listens") ? LISTENS : DOES_NOT);
          void server.transformIndexHtml(url, html).then((text) => {
            response.end(text);
          }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${vite.origin}/pages/listens`);
    await expect.poll(() => drawn(page)).toBe('[1,"a",false,0,"0.5"]');
    const inner = page
      .frames()
      .find((frame) => frame.parentFrame()?.parentFrame() != null);
    if (inner === undefined) throw new Error("No drawing frame");
    await next(page, { pending: true });
    await expect.poll(() => drawn(page)).toBe('[1,"a",true,0,"0.5"]');
    await next(page, { n: 2, split: "b", pending: false });
    await expect.poll(() => drawn(page)).toBe('[2,"b",false,0,"0.5"]');
    // A page filter reaches it in place too.
    await next(page, { conditions: [{ expr: "true" }] });
    await expect.poll(() => drawn(page)).toBe('[2,"b",false,1,"0.5"]');
    // So do the names and formats of another split's columns.
    await next(page, { figures: { formats: { rate: "0%" }, meanings: {} } });
    await expect.poll(() => drawn(page)).toBe('[2,"b",false,1,"50%"]');
    // The same document drew all five: the script ran once.
    expect(
      await inner.evaluate((): unknown => Reflect.get(window, "started")),
    ).toBe(1);

    await page.goto(`${vite.origin}/pages/does-not`);
    await expect.poll(() => drawn(page)).toBe('[1,"a",false,0,"0.5"]');
    await next(page, { n: 3 });
    await expect.poll(() => drawn(page)).toBe('[3,"a",false,0,"0.5"]');
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);
