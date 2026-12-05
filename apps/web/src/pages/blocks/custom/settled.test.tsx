import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { loadDespiteNetworkChanges } from "../../../test-network";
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
    const { page } = await loadDespiteNetworkChanges(
      () => launched.newPage({ viewport: { width: 1280, height: 800 } }),
      async (opened) => {
        await opened.goto(`${vite.origin}/painted-drawing`);
        await opened.locator('body[data-settled="passed"]').waitFor();
      },
    );
    expect(
      await page.locator("body").getAttribute("data-painted-when-settled"),
    ).toBe("yes");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);
