import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing makes a metric's name open what it means, in the page's own box:
// the words are the metric's, the box stands under the name inside the
// drawing's own frame, a press elsewhere closes it, and on a phone it is a
// sheet at the foot of the screen. A name that is no metric of the block is
// not made one.
const SCRIPT = `
  document.body.innerHTML = '<p style="margin:0;padding:24px"><span id="a" style="display:inline-block">Sales</span> <span id="b">Nothing</span></p>';
  const made = [mb.metricName(document.getElementById("a"), "net_sales"), mb.metricName(document.getElementById("b"), "ops.nothing")];
  console.log("drawn made: " + JSON.stringify(made));
`;

it("opens a metric's words under a drawn name, and as a sheet on a phone", async () => {
  const vite = await startTestVite({
    name: "metric-name-test",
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
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {figuresOfDrawn} from "/src/pages/blocks/custom/metric-figures.ts";
        const drawn = {"sales.net_sales": {label: "Net sales", text: "Sales after returns.", tags: ["unit:money"], format: "#,##0", short_name: "Sales"}};
        const made = figuresOfDrawn(drawn, [{dataset: "sales", metric: "net_sales"}]);
        const fixed = {
          script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          figures: made,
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
    browser = await chromium.launch();
    const open = async (phone: boolean) => {
      const context = await browser?.newContext(
        phone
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
      await page.goto(`${vite.origin}/pages/sales/overview`);
      const name = page
        .frameLocator("iframe")
        .frameLocator("iframe")
        .locator("#a");
      await name.waitFor({ timeout: 30_000 });
      await expect
        .poll(() => said.find((line) => line.startsWith("drawn made")))
        .toBe("drawn made: [true,false]");
      return { page, name };
    };

    // A pointer: resting on the name opens the metric's governed name and first sentence.
    const desk = await open(false);
    await desk.name.hover();
    const box = desk.page.locator(".hint-panel");
    await expect.poll(() => box.textContent()).toContain("Net sales");
    expect(await box.textContent()).toContain("Sales after returns.");
    await expect.poll(() => box.getAttribute("data-explained")).toBe("pointed");
    // Opened by pointing it lets the pointer through, so it offers no link.
    expect(await box.locator("a").count()).toBe(0);
    // It stands under the name and inside the drawing.
    const at = await box.boundingBox();
    const where = await desk.name.boundingBox();
    expect(at?.y ?? 0).toBeGreaterThanOrEqual(
      (where?.y ?? 0) + (where?.height ?? 0),
    );
    // A click keeps it; a press elsewhere in the drawing closes it.
    await desk.name.click();
    await desk.page.mouse.move(900, 600);
    await expect.poll(() => box.getAttribute("data-explained")).toBe("kept");
    // A kept one takes the reader to the metric's own page.
    await expect
      .poll(() => box.locator("a").textContent())
      .toBe("Open the metric page");
    expect(await box.locator("a").getAttribute("href")).toBe(
      "/catalog/metrics/sales/net_sales",
    );
    await desk.page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .locator("body")
      .click({ position: { x: 600, y: 5 } });
    await expect.poll(() => box.count()).toBe(0);

    // A phone: a tap opens it as a sheet at the foot of the screen.
    const phone = await open(true);
    await phone.name.tap();
    const sheet = phone.page.locator(".hint-panel");
    await expect.poll(() => sheet.getAttribute("data-sheet")).toBe("");
    const foot = await sheet.boundingBox();
    expect((foot?.y ?? 0) + (foot?.height ?? 0)).toBeGreaterThan(690);
    expect(foot?.width ?? 0).toBeGreaterThan(360);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 120_000);
