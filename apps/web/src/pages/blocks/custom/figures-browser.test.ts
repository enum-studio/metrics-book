import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing writes a metric's number as the block does with mb.format, and
// reads the governed name and sentence of a column with mb.meaning, in its
// own frame. A script that reads neither draws as before.
const SCRIPT = `
  document.body.dataset.drawn = JSON.stringify([
    mb.format(1234.5, "net_sales"),
    mb.format(1250000, "net_sales", true),
    mb.format(0.256, "return_rate"),
    mb.format(null, "net_sales"),
    mb.format(7, "unknown"),
    mb.meaning("net_sales"),
    mb.meaning("constructor"),
    mb.meaning("nothing"),
    Anfra.block.data.n,
  ]);
`;

const fixture =
  () => `<!doctype html><body><div id="root"></div><script type="module">
  import {createElement as h} from "react";
  import {createRoot} from "react-dom/client";
  import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
  import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
  import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
  import {PreviewFrame} from "/src/pages/preview-context.ts";
  const steady = {
    script: ${JSON.stringify(SCRIPT)}, datasets: {}, actions: [], data: {n: 1},
    brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
    filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
    figures: {
      formats: {net_sales: "#,##0.0", return_rate: "0.0%"},
      meanings: {net_sales: {name: "Net sales", text: "What members paid, after refunds."}},
    },
  };
  const root = createRootRoute();
  const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(CustomFrame, steady)});
  createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
</script>`;

it("writes numbers and names in the frame as the block does", async () => {
  const vite = await startTestVite({
    name: "figures-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(url, fixture()).then((text) => {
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
    await page.goto(`${vite.origin}/pages/figures`);
    await expect
      .poll(() =>
        page
          .frameLocator("iframe")
          .frameLocator("iframe")
          .locator("body")
          .getAttribute("data-drawn"),
      )
      .toBe(
        JSON.stringify([
          "1,234.5",
          "1.3m",
          "25.6%",
          "No value",
          "7",
          { name: "Net sales", text: "What members paid, after refunds." },
          null,
          null,
          1,
        ]),
      );
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);
