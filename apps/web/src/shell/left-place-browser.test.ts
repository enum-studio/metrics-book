import { chromium, type Browser } from "@playwright/test";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

// Back opens a list where the reader left it: the window's scroll and the
// table's own, though its blocks arrive after the screen has rendered. Only a
// browser lays the screen out and keeps a history that scrolls.
const HTML = `<!doctype html><body style="margin:0"><style>.table-frame{height:400px;overflow-y:auto}</style><div id="root"></div><script type="module">
  import {createElement as h, useEffect, useState} from "react";
  import {createRoot} from "react-dom/client";
  import {createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider} from "@tanstack/react-router";
  import {keepPlaces} from "/src/shell/left-place.ts";
  const rows = Array.from({length: 60}, (_, index) => index);
  // A block takes its room and its rows only once its answer is in.
  function Late({after, id, children}) {
    const [here, setHere] = useState(false);
    useEffect(() => { const timer = setTimeout(() => setHere(true), after); return () => clearTimeout(timer); }, []);
    return h("div", {"data-block-id": id}, here ? children : "Loading");
  }
  const table = (to) => h("div", {className: "table-frame"}, rows.map((row) => h("div", {key: row, style: {height: 40}}, h(Link, {to, id: "row-" + row}, "Row " + row))));
  const root = createRootRoute({component: () => h("main", null, h(Outlet))});
  const list = createRoute({getParentRoute: () => root, path: "/list", component: () => h("div", null,
    h(Late, {id: "0.0", after: 700}, h("div", {style: {height: 1500}}, "Tiles")),
    h(Late, {id: "1.0", after: 300}, table("/one")),
    h("div", {style: {height: 900}}, "Below"))});
  const one = createRoute({getParentRoute: () => root, path: "/one", component: () => h("div", null,
    h("h1", null, "One"), h("div", {style: {height: 1500}}, "Tiles"),
    h(Late, {id: "1.0", after: 0}, table("/list")), h(Link, {to: "/list", id: "again"}, "List"), h("div", {style: {height: 900}}, "Below"))});
  const router = createRouter({routeTree: root.addChildren([list, one])});
  keepPlaces(router);
  createRoot(document.getElementById("root")).render(h(RouterProvider, {router}));
</script>`;

it("opens a screen where the reader left it on Back, and at the top on a new visit", async () => {
  const vite = await startTestVite({
    name: "left-place-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url !== "/list" && url !== "/one") {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        void server.transformIndexHtml(url, HTML).then((html) => {
          response.end(html);
        }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({
      viewport: { width: 1000, height: 700 },
    });
    const place = () =>
      page.evaluate(() => [
        Math.round(scrollY),
        document.querySelector(".table-frame")?.scrollTop ?? -1,
      ]);
    const settled = (top: number, table: number) =>
      expect.poll(place, { timeout: 5_000 }).toEqual([top, table]);
    const leave = async () => {
      await page.locator("#row-20").click();
      await page.locator("h1").waitFor();
    };

    await page.goto(`${vite.origin}/list`);
    await expect
      .poll(() => page.evaluate(() => document.body.scrollHeight), {
        timeout: 30_000,
      })
      .toBeGreaterThan(2_700);
    await page.evaluate(() => {
      scrollTo(0, 1400);
      document.querySelector(".table-frame")?.scrollTo(0, 640);
    });
    await leave();
    // The next screen opens at its top, its table with it.
    await settled(0, 0);
    await page.evaluate(() => {
      scrollTo(0, 1450);
    });
    await page.goBack();
    // Both blocks are in only 700 ms later: the place waits for them.
    await settled(1400, 640);
    await page.waitForTimeout(2_000);
    expect(await place()).toEqual([1400, 640]);
    await page.goForward();
    await settled(1450, 0);
    // A link to the same screen is a new visit.
    await page.locator("#again").click();
    await page.waitForTimeout(1_000);
    expect((await place())[0]).toBe(0);

    // The reader moves on before the blocks are in: nothing pulls them back.
    await page.goBack();
    await settled(1450, 0);
    // The browser itself keeps the text in view as blocks arrive above it,
    // which would move the screen here too.
    await page.evaluate(() => {
      document.body.style.overflowAnchor = "none";
    });
    await page.goBack();
    await page.mouse.move(500, 300);
    await page.mouse.wheel(0, -50);
    await page.waitForTimeout(1_200);
    // Both blocks are in, so the place could be reached, and is not taken.
    expect(
      await page.evaluate(() => document.body.scrollHeight),
    ).toBeGreaterThan(2_700);
    expect((await place())[0]).toBeLessThan(300);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
