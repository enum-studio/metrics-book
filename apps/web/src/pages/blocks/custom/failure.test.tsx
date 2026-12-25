import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// Each is one project's script, drawn as the page draws it.
const SCRIPTS = {
  // The host once had a global of this name, and the browser then refused the
  // project's script whole.
  named: `const drawing = "Drawn"; document.body.textContent = drawing;`,
  unstarted: `const = ;`,
  thrown: `document.body.textContent = "Half"; missing();`,
  late: `document.body.textContent = "Drawn";`,
  resized: `document.body.textContent = "Drawn";
    window.dispatchEvent(new ErrorEvent("error", {message: "ResizeObserver loop completed with undelivered notifications."}));`,
};

it("shows an error in place of a block whose script fails, and keeps a drawing that stands", async () => {
  const vite = await startTestVite({
    name: "custom-failure-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/report-frame") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><body></body>");
          return;
        }
        if (request.url !== "/custom-failure-test") {
          next();
          return;
        }
        const html = `<!doctype html><body><script type="module">
          import {createElement} from "react";
          import {createRoot} from "react-dom/client";
          import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
          import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
          import {pageFilters} from "/src/pages/filters.ts";
          // Short, so every frame is in view: a browser draws none below the fold.
          const shared = {
            inputs: {height: 60}, parameter: null, width: "half", theme: "light", data: [], datasets: {}, actions: [],
            filters: pageFilters([], {}, {today: "2026-12-07", weekStarts: "monday"}),
            brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)},
          };
          for (const [id, script] of Object.entries(${JSON.stringify(SCRIPTS)})) {
            const place = document.createElement("div");
            place.id = id;
            document.body.append(place);
            createRoot(place).render(createElement(QueryClientProvider, {client: new QueryClient()}, createElement(CustomFrame, {...shared, script})));
          }
        </script>`;
        response.setHeader("content-type", "text/html");
        void server
          .transformIndexHtml("/custom-failure-test", html)
          .then((html) => {
            response.end(html);
          }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const page = await launched.newPage();
    await page.goto(`${vite.origin}/custom-failure-test`);
    const drawn = (id: string) =>
      page
        .frameLocator(`#${id} > iframe`)
        .frameLocator("iframe")
        .getByText("Drawn");
    for (const id of ["unstarted", "thrown"]) {
      await page.locator(`#${id} [role=alert]`).waitFor();
      expect(await page.locator(`#${id} > iframe`).isVisible()).toBe(false);
    }
    for (const id of ["named", "late", "resized"]) {
      await page
        .locator(`#${id} > iframe[data-custom-settled="passed"]`)
        .waitFor();
      await drawn(id).waitFor();
    }
    // A fault after the block has drawn, such as in a click, is told to an
    // export but takes nothing off the screen.
    await drawn("late").evaluate(() => {
      setTimeout(() => {
        throw new Error("late");
      });
    });
    await page
      .locator('#late > iframe[data-custom-settled="failed"]')
      .waitFor();
    expect(await drawn("late").isVisible()).toBe(true);
    for (const id of ["named", "late", "resized"])
      expect(await page.locator(`#${id} [role=alert]`).count()).toBe(0);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);
