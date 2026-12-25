import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { blockDefinition } from ".";

it("waits for an animation-frame drawing before settling a custom block", async () => {
  const definition = JSON.stringify(
    blockDefinition(`window.addEventListener("load", () => {
      requestAnimationFrame(() => window.parent.postMessage("drawing-painted", "*"));
    });`),
  ).replaceAll("<", "\\u003c");
  const vite = await startTestVite({
    name: "painted-drawing",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== "/painted-drawing") {
          next();
          return;
        }
        const html = `<!doctype html><body><script type="module">
          import {mountReport} from "/src/reports/host.ts";
          window.addEventListener("message", event => {
            if (event.data === "drawing-painted") document.body.dataset.painted="yes";
          });
          mountReport(document.body, ${definition}, {}, "light", "Drawing", false, ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, {plugins: [], onSettled(state) {
            document.body.dataset.settled=state;
            if (state === "passed") document.body.dataset.paintedWhenSettled=document.body.dataset.painted ?? "no";
          }});
        </script>`;
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml("/painted-drawing", html)
          .then((html) => {
            response.end(html);
          }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const launched = browser;
    const page = await launched.newPage({
      viewport: { width: 1280, height: 800 },
    });
    await page.goto(`${vite.origin}/painted-drawing`);
    await page.locator('body[data-settled="passed"]').waitFor();
    expect(
      await page.locator("body").getAttribute("data-painted-when-settled"),
    ).toBe("yes");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);

// The export counts a page's loading blocks once, when the page has settled
// (stack/runner report_previews.py): a frame that says it has drawn while it is
// still loading fails every PDF, slide and stored preview of its page.
it.each([
  ["one that fits late", "setTimeout(() => mb.fit(700), 900);", "700px"],
  ["one that never fits", "document.body.append('Drawn');", "320px"],
])(
  "keeps an export waiting for a drawing, %s, until it may no longer fit",
  async (_, script, height) => {
    const vite = await startTestVite({
      name: "fitted-drawing",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const url = request.url ?? "";
          if (url === "/report-preview-frame") {
            response.setHeader("content-type", "text/html");
            response.end("<!doctype html><title>Report</title>");
          } else if (url.startsWith("/pages/")) {
            const html = `<!doctype html><body><div id="root"></div><script type="module">
          import {createElement as h} from "react";
          import {createRoot} from "react-dom/client";
          import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
          import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
          import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
          import {PreviewFrame} from "/src/pages/preview-context.ts";
          import {watchPageSettled} from "/src/pages/settled.ts";
          const client = new QueryClient();
          client.setQueryData(["pages", "page", "overview"], {sections: []});
          // What the export does: at the page's first word, it counts.
          new MutationObserver(() => {
            const settled = document.body.dataset.pageSettled;
            if (settled === undefined || document.body.dataset.counted) return;
            document.body.dataset.counted = JSON.stringify([settled, document.querySelectorAll("[data-loading]").length, document.querySelector("iframe").style.height]);
          }).observe(document.body, {attributes: true, attributeFilter: ["data-page-settled"]});
          const fixed = {
            script: ${JSON.stringify(script)}, data: [], datasets: {}, actions: [],
            brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
            filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          };
          const root = createRootRoute();
          const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(CustomFrame, fixed)});
          createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client}, h(PreviewFrame.Provider, {value: "/report-preview-frame"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
          const shown = setInterval(() => {
            if (document.querySelector("iframe") === null) return;
            clearInterval(shown);
            watchPageSettled(client);
          }, 5);
        </script>`;
            response.setHeader("content-type", "text/html");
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
      await page.goto(`${vite.origin}/pages/overview`);
      await expect
        .poll(() => page.locator("body").getAttribute("data-counted"), {
          timeout: 20_000,
        })
        .toBe(JSON.stringify(["passed", 0, height]));
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  60_000,
);
