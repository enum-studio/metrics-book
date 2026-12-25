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
  // It listens for as long as it stands: the page never hears of an end.
  document.body.dataset.remover = typeof mb.onData(draw);
`;
const DOES_NOT = `
  document.body.dataset.drawn = JSON.stringify([Anfra.block.data.n, Anfra.block.chosen.split, Anfra.block.pending, Anfra.block.filters.input.conditions.length, mb.format(0.5, "rate")]);
`;
// Two listeners: the first fails to draw the second answer, the other goes on.
const FAILS = (fault: string) => `
  const draw = (block) => {
    if (block.data.n === 2) { ${fault} }
    document.body.dataset.drawn = String(block.data.n);
  };
  draw(Anfra.block);
  mb.onData(draw);
  mb.onData((block) => { document.body.dataset.other = String(block.data.n); });
`;
const FAULTS: Record<string, string> = {
  throws: FAILS(`throw new Error("no draw");`),
  rejects: FAILS(`return Promise.reject(new Error("no draw"));`),
  // Told by the browser alone, as the draw had returned.
  frames: FAILS(
    `requestAnimationFrame(() => { throw new Error("no draw"); }); return;`,
  ),
};
const SCRIPTS: Record<string, string> = {
  listens: LISTENS,
  "does-not": DOES_NOT,
  comment: `/* mb.onData(draw) */ ${DOES_NOT}`,
  ...FAULTS,
};

const fixture = (
  script: string,
) => `<!doctype html><body><div id="root"></div><script type="module">
  import {createElement as h, useState} from "react";
  import {createRoot} from "react-dom/client";
  import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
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
  // An export draws in a frame of its own.
  const at = location.search === "?export" ? "/report-preview-frame" : "/drawing";
  function Drawn() {
    const [state, set] = useState({n: 1, split: "a", pending: false, conditions: [], figures: {formats: {}, meanings: {}}, actions: steady.actions});
    window.next = (change) => set((before) => ({...before, ...change}));
    return h(CustomFrame, {...steady, data: {n: state.n}, chosen: {split: state.split}, pending: state.pending, figures: state.figures, actions: state.actions, filters: {input: {conditions: state.conditions}}});
  }
  const root = createRootRoute();
  const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: Drawn});
  createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: at}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
</script>`;

/** Gives the block a new answer or choice, as a read or a click would. */
async function next(page: Page, change: Record<string, unknown>) {
  await page.evaluate((given) => {
    (Reflect.get(window, "next") as (change: unknown) => void)(given);
  }, change);
}

async function drawn(page: Page, name = "drawn") {
  return page
    .frameLocator("iframe")
    .frameLocator("iframe")
    .locator("body")
    .getAttribute(`data-${name}`);
}

/** What the outer frame tells an export. */
const settled = (page: Page) =>
  page.locator("iframe").first().getAttribute("data-custom-settled");

const served = () =>
  startTestVite({
    name: "stream-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing" || url === "/report-preview-frame") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          const html = fixture(
            SCRIPTS[url.split("?")[0]?.split("/").at(-1) ?? ""] ?? "",
          );
          void server.transformIndexHtml(url, html).then((text) => {
            response.end(text);
          }, next);
        } else next();
      });
    },
  });

it("draws a new answer in place for a drawing that listens, and starts again for one that does not", async () => {
  const vite = await served();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`${vite.origin}/pages/listens`);
    await expect.poll(() => drawn(page)).toBe('[1,"a",false,0,"0.5"]');
    expect(await drawn(page, "remover")).toBe("undefined");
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
    await expect.poll(() => settled(page)).toBe("passed");
    // What an export would read in the moment the new, empty document stands
    // in the frame: a late answer, then anything else that starts it again.
    await page.evaluate(() => {
      const outer = document.querySelector("iframe");
      const seen: unknown[] = [];
      Reflect.set(window, "seen", seen);
      new MutationObserver((changes) => {
        if (changes.some(({ addedNodes }) => addedNodes.length > 0))
          seen.push(outer?.getAttribute("data-custom-settled"));
      }).observe(outer?.contentDocument?.body ?? document, { childList: true });
    });
    const seen = () =>
      page.evaluate((): unknown => Reflect.get(window, "seen"));
    await next(page, { n: 3 });
    await expect.poll(() => drawn(page)).toBe('[3,"a",false,0,"0.5"]');
    await expect.poll(() => settled(page)).toBe("passed");
    expect(await seen()).toEqual(["pending"]);
    await next(page, { actions: [] });
    await expect.poll(seen).toEqual(["pending", "pending"]);
    await expect.poll(() => settled(page)).toBe("passed");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

it("puts its Tab stops beside a drawing that listens on the page, never in an export or beside one that does not", async () => {
  const vite = await served();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    const stops = page.frameLocator("iframe").locator("[tabindex]");
    await page.goto(`${vite.origin}/pages/listens`);
    await expect.poll(() => stops.count()).toBe(2);
    for (const path of ["listens?export", "does-not", "comment"]) {
      await page.goto(`${vite.origin}/pages/${path}`);
      await expect
        .poll(() => settled(page), { message: path, timeout: 10_000 })
        .toBe("passed");
      expect(await stops.count(), path).toBe(0);
    }
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

it("shows an error where a later answer cannot be drawn, tells an export, and draws the next one", async () => {
  const vite = await served();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    const alert = page.getByRole("alert");
    for (const fault of Object.keys(FAULTS)) {
      await page.goto(`${vite.origin}/pages/${fault}`);
      await expect.poll(() => drawn(page), { message: fault }).toBe("1");
      await expect.poll(() => settled(page)).toBe("passed");
      await next(page, { n: 2 });
      await alert.waitFor();
      expect(await page.locator("iframe").first().isVisible()).toBe(false);
      expect(await settled(page)).toBe("failed");
      // The other listener was called all the same.
      expect(await drawn(page, "other")).toBe("2");
      await next(page, { n: 3 });
      await expect.poll(() => drawn(page), { message: fault }).toBe("3");
      await alert.waitFor({ state: "detached" });
      await expect.poll(() => settled(page)).toBe("passed");
    }
    // A fault long after an update, as in a click, takes nothing off the screen.
    await next(page, { n: 4 });
    await expect.poll(() => drawn(page)).toBe("4");
    await page.waitForTimeout(1700);
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .locator("body")
      .evaluate(() => {
        setTimeout(() => {
          throw new Error("late");
        });
      });
    await expect.poll(() => settled(page)).toBe("failed");
    expect(await alert.count()).toBe(0);
    expect(await page.locator("iframe").first().isVisible()).toBe(true);
    // The next answer starts it again, so an export passes once more.
    await next(page, { n: 5 });
    await expect.poll(() => drawn(page)).toBe("5");
    await expect.poll(() => settled(page)).toBe("passed");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
