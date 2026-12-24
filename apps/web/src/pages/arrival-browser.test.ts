import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

// A link to a block scrolls a long page to it while the blocks above still
// arrive, and stops for the reader. Only a browser lays a page out and scrolls.
// Without the browser's own anchoring, which not every browser has, a block
// that grows above moves the page unless the arrival follows it.
const HTML = `<!doctype html><body style="margin:0"><style>:root{--mb-accent:green}body.unanchored{overflow-anchor:none}</style><div id="root"></div><script type="module">
  if (new URLSearchParams(location.search).has("unanchored")) document.body.className = "unanchored";
  // Where each scroll of the page aimed.
  window.aimed = [];
  const scroll = window.scrollTo.bind(window);
  window.scrollTo = (to) => { window.aimed.push(to); scroll(to); };
  import {createElement as h, useEffect, useState} from "react";
  import {createRoot} from "react-dom/client";
  import {createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider} from "@tanstack/react-router";
  import {keepPlaces} from "/src/shell/left-place.ts";
  import {useBlockArrival} from "/src/pages/arrival.ts";
  import {blockLink, blockTarget} from "/src/search/block-link.ts";
  import "/src/pages/dashboard.css";
  import "/src/space/space.css";
  const late = Number(new URLSearchParams(location.search).get("late") ?? 700);
  const keys = [["aaaaaaaaaaaa", "bbbbbbbbbbbb"], ["cccccccccccc"], ["dddddddddddd"]];
  const hit = new URLSearchParams(location.search).has("tiles") ? "2.0-dddddddddddd" : "1.0-cccccccccccc";
  function Block({id, after, height, title}) {
    const [here, setHere] = useState(after === 0);
    useEffect(() => { const timer = setTimeout(() => setHere(true), after); return () => clearTimeout(timer); }, []);
    return h("div", {className: "block-host", "data-block": "trend", "data-block-id": id, tabIndex: -1, style: {height: here ? height : 40}},
      title && h("h3", {"data-block-title": ""}, title),
      h("button", {type: "button", className: "space-add"}, "Add"));
  }
  const root = createRootRoute({component: () => h("main", null, h(Outlet))});
  const search = createRoute({getParentRoute: () => root, path: "/", component: () =>
    h(Link, {...blockLink(blockTarget({id: "block:sales/" + hit})), id: "hit"}, "Margin")});
  const page = createRoute({getParentRoute: () => root, path: "/pages/$", component: function Sales() {
    useBlockArrival(keys);
    return h("div", null,
      h("section", null, h(Block, {id: "0.0", after: 100, height: 900}), h(Block, {id: "0.1", after: late, height: 1200})),
      h("section", null, h("h2", null, "Margin"), h(Block, {id: "1.0", after: 0, height: 300})),
      // Key numbers on a dashboard: their block has no box of its own.
      hit.startsWith("2.0") && h("section", null, h("h2", null, "Totals"), h("div", {className: "dashboard-metrics"},
        h("div", {"data-block": "kpi_tiles", "data-block-id": "2.0", tabIndex: -1},
          h("div", {className: "mb-kpi-row"}, h("div", {className: "mb-kpi", style: {height: 150}}, "Orders"))))),
      h(Link, {to: "/", id: "away"}, "Away"),
      h("div", {style: {height: 1200}}));
  }});
  const router = createRouter({routeTree: root.addChildren([search, page])});
  keepPlaces(router);
  createRoot(document.getElementById("root")).render(h(RouterProvider, {router}));
</script>`;

let browser: Browser;
let vite: Awaited<ReturnType<typeof startTestVite>>;
beforeAll(async () => {
  vite = await startTestVite({
    name: "arrival-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (!url.startsWith("/?") && url !== "/") {
          next();
          return;
        }
        void server
          .transformIndexHtml(url, HTML)
          .then((html) => response.end(html), next);
      });
    },
  });
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await vite.close();
});

const opened = async (query: string, motion?: "reduce") => {
  const tab = await browser.newPage({
    viewport: { width: 800, height: 600 },
    ...(motion && { reducedMotion: motion }),
  });
  await tab.goto(`${vite.origin}/${query}`);
  await tab.click("#hit");
  return tab;
};
const block = '[data-block-id="1.0"]';
const top = (tab: Page) =>
  tab.$eval(block, (each) => Math.round(each.getBoundingClientRect().top));
const at = (tab: Page) => tab.evaluate(() => window.scrollY);
const arrived = (tab: Page) => expect.poll(() => top(tab)).toBe(112);
/** The block above has answered and taken its room. */
const grown = async (tab: Page) => {
  await tab.waitForFunction(
    () =>
      document.querySelector('[data-block-id="0.1"]')?.clientHeight === 1200,
  );
  await tab.waitForTimeout(500);
};

it("arrives at the last block of a long page and stays where the reader goes", async () => {
  const tab = await opened("?q=margin");
  // The blocks above are still to come.
  await arrived(tab);
  await expect
    .poll(() => tab.$eval(block, (each) => each.clientHeight))
    .toBe(300);
  await expect.poll(() => at(tab)).toBeGreaterThan(1900);
  await arrived(tab);
  expect(
    await tab.$eval(block, (each) => [
      document.activeElement === each,
      each.getAttribute("role"),
      each.getAttribute("aria-label"),
      each.hasAttribute("data-arrived"),
    ]),
  ).toEqual([true, "group", "Margin", true]);
  // The Add button the focus would show keeps out of the mark, then shows.
  const add = () =>
    tab.$eval(
      `${block} > .space-add`,
      (each) => getComputedStyle(each).opacity,
    );
  expect(await add()).toBe("0");
  await expect.poll(add, { timeout: 5_000 }).toBe("1");

  // Back goes to the search with its words.
  await tab.goBack();
  await expect.poll(() => tab.url()).toContain("?q=margin");
  await tab.goForward();
  // The same visit again is a return, not a second arrival.
  await arrived(tab);
  await tab.mouse.wheel(0, -500);
  await expect.poll(() => top(tab)).toBeGreaterThan(400);
  // Where they leave from: the link, brought on screen by hand, so that the
  // click scrolls nothing.
  await tab.$eval("#away", (each) => {
    each.scrollIntoView({ block: "center" });
  });
  const left = await at(tab);
  await tab.click("#away");
  await tab.goBack();
  await tab.waitForTimeout(1500);
  expect(Math.abs((await at(tab)) - left)).toBeLessThan(5);
  await tab.close();
});

it("follows a block that answers late, with no anchoring by the browser", async () => {
  const tab = await opened("?unanchored&late=4000", "reduce");
  await arrived(tab);
  await grown(tab);
  await arrived(tab);
  await tab.close();
});

it.each([
  ["turns the wheel", (tab: Page) => tab.mouse.wheel(0, -400)],
  ["presses a key", (tab: Page) => tab.keyboard.press("PageUp")],
  [
    "touches the page",
    async (tab: Page) => {
      await tab.mouse.click(400, 500);
      await tab.evaluate(() => {
        window.scrollBy(0, -400);
      });
    },
  ],
  [
    "drags the scrollbar, which the page hears nothing of",
    (tab: Page) =>
      tab.evaluate(() => {
        window.scrollBy(0, -400);
      }),
  ],
])("never pulls the page from a reader who %s", async (_what, act) => {
  const tab = await opened("?unanchored&late=4000", "reduce");
  await arrived(tab);
  await act(tab);
  await tab.waitForTimeout(600);
  const left = await at(tab);
  // A block above arrives after the reader has moved.
  await grown(tab);
  expect(await at(tab)).toBe(left);
  await tab.close();
});

it("gives up after 10 seconds", async () => {
  const tab = await opened("?unanchored&late=11500", "reduce");
  await arrived(tab);
  const where = await at(tab);
  await grown(tab);
  expect(await at(tab)).toBe(where);
  await tab.close();
});

it("arrives at key numbers, whose block has no box until it is marked", async () => {
  // Nothing answers late here, so the first aim is the only one there is to take.
  const tab = await opened("?tiles&late=200", "reduce");
  const tiles = '[data-block-id="2.0"]';
  await expect
    .poll(() =>
      tab.$eval(`${tiles} .mb-kpi`, (each) =>
        Math.round(each.getBoundingClientRect().top),
      ),
    )
    .toBeLessThan(200);
  await grown(tab);
  expect(
    await tab.$eval(tiles, (each) => [
      Math.round(each.getBoundingClientRect().top),
      document.activeElement === each,
      each.getAttribute("aria-label"),
      getComputedStyle(each).outlineStyle,
    ]),
  ).toEqual([112, true, "Totals", "solid"]);
  // It goes straight there: the box is there before it is measured. The
  // router's own scroll to the top names no behavior.
  expect(
    await tab.evaluate(
      "Math.round(window.aimed.find((to) => to.behavior).top)",
    ),
  ).toBe(Math.round(await at(tab)));
  await tab.close();
});
