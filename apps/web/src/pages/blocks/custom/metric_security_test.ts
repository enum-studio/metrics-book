import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing asks for metrics by name. The host answers only what its lookup
// gives, which is what the reader may see, and asks it only for plain names, at
// most 100. A name the lookup does not know answers undefined, as does a
// name that is not a plain identifier, and the drawing is told no reason.
const SCRIPT = `
  const say = (name, value) => console.log("drawn " + name + ": " + JSON.stringify(value));
  const ask = async name => {
    try { return await mb.metric(name); } catch (error) { return "refused: " + error.message; }
  };
  (async () => {
    const known = await ask("net_sales");
    say("known", known && [known.name, known.text, known.unit, known.direction, known.adds_up, Object.keys(known).sort()]);
    say("hidden", await ask("margin"));
    say("proto", await ask("__proto__"));
    say("path", await ask("../secrets"));
    say("long", await ask("x".repeat(500)));
    say("number", await ask(42));
    // After the lookup the name works in the frame, with no further message.
    say("format", mb.format(1234.5, "net_sales"));
    say("meaning", mb.meaning("net_sales"));
    say("better", [mb.tone("net_sales", 5), mb.tone("net_sales", -5), mb.tone("net_sales", 0), mb.tone("margin", 5)]);
    let refused = 0;
    for (let each = 0; each < 120; each += 1) {
      const answer = await ask("m" + each);
      if (typeof answer === "string") refused += 1;
    }
    say("flood", refused);
  })();
`;

it("answers a metric by name only as the lookup does, and tells no reason", async () => {
  const vite = await startTestVite({
    name: "metric-test",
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
        window.asked = [];
        const known = {name: "Net sales", dataset: "sales", text: "Sales after returns.", format: "currency", unit: "money", rollup: "sum", direction: "higher_is_better", adds_up: true};
        const fixed = {
          script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          lookup: async (name) => { window.asked.push(name); return name === "net_sales" ? known : undefined; },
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
    const said = new Map<string, string>();
    page.on("console", (message) => {
      const line = message.text();
      if (!line.startsWith("drawn ")) return;
      const at = line.indexOf(": ");
      said.set(line.slice(6, at), line.slice(at + 2));
    });
    await page.goto(`${vite.origin}/pages/sales/overview`);
    await expect.poll(() => said.has("flood"), { timeout: 30_000 }).toBe(true);
    expect(said.get("known")).toBe(
      JSON.stringify([
        "Net sales",
        "Sales after returns.",
        "money",
        "higher_is_better",
        true,
        [
          "adds_up",
          "dataset",
          "direction",
          "format",
          "name",
          "rollup",
          "text",
          "unit",
        ],
      ]),
    );
    // A name the lookup does not know, and one that is no plain name.
    expect(said.get("hidden")).toBe("undefined");
    for (const name of ["proto", "path", "long", "number"])
      expect(said.get(name), name).toContain("refused");
    expect(said.get("format")).toBeDefined();
    expect(said.get("meaning")).toBe(
      JSON.stringify({ name: "Net sales", text: "Sales after returns." }),
    );
    expect(said.get("better")).toBe(
      JSON.stringify(["better", "worse", "neither", "neither"]),
    );
    // Names that are not plain never reach the lookup, and no more than a
    // hundred do.
    const asked = await page.evaluate(
      (): unknown => Reflect.get(window, "asked") as unknown,
    );
    expect(asked).toEqual(
      expect.not.arrayContaining(["__proto__", "../secrets"]),
    );
    expect((asked as string[]).length).toBeLessThanOrEqual(100);
    expect(Number(said.get("flood"))).toBeGreaterThanOrEqual(20);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
