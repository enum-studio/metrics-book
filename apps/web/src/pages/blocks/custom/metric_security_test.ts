import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// A drawing is told what the page read described for this reader and asks for
// nothing: a name that is not among them answers undefined, as does a name
// that is not a plain identifier, and no request leaves the page. Two datasets
// that share a bare name are asked for as dataset.metric. A change is written
// by the host with the table's own rule.
const SCRIPT = `
  const say = (name, value) => console.log("drawn " + name + ": " + JSON.stringify(value));
  const ask = async name => {
    try { return await mb.metric(name); } catch (error) { return "refused: " + error.message; }
  };
  (async () => {
    const known = await ask("net_sales");
    say("known", known && [known.name, known.short_name, known.text, known.unit, known.direction, known.adds_up, Object.keys(known).sort()]);
    say("qualified", (await ask("sales.net_sales")).name);
    say("hidden", await ask("margin"));
    say("other", await ask("ops.net_sales"));
    say("shared", await ask("orders"));
    say("sharedqualified", [(await ask("sales.orders")).name, (await ask("returns.orders")).name]);
    for (const [key, name] of [["proto", "__proto__"], ["path", "../secrets"], ["long", "x".repeat(500)], ["number", 42], ["where", "net_sales | where(x)"], ["empty", ""]])
      say(key, await ask(name));
    say("format", mb.format(1234.5, "net_sales"));
    say("meaning", mb.meaning("net_sales"));
    say("up", await mb.change("net_sales", 120, 100));
    say("down", await mb.change("net_sales", 80, 100));
    say("flat", await mb.change("net_sales", 100.01, 100));
    say("rate", await mb.change("conversion", 0.25, 0.2));
    say("none", [await mb.change("net_sales", 5, 0), await mb.change("margin", 5, 1), await mb.change("net_sales", "x", 1)]);
    // Figures that arrive later reach a drawing that was mounted before them:
    // the same change is judged by the metric's new direction.
    mb.onData(async () => say("streamed", await mb.change("net_sales", 120, 100)));
    say("done", true);
  })();
`;

it("answers a metric only from what the page read described, and tells no reason", async () => {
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
        import {createElement as h, useState} from "react";
        import {createRoot} from "react-dom/client";
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        import {figuresOfDrawn} from "/src/pages/blocks/custom/metric-figures.ts";
        window.requested = [];
        const realFetch = window.fetch;
        window.fetch = (...given) => { window.requested.push(String(given[0])); return realFetch(...given); };
        const item = (label, text, tags, format, short) => ({label, text, tags, format, ...(short ? {short_name: short} : {})});
        const drawn = {
          "sales.net_sales": item("Net sales", "Sales after returns.", ["unit:money", "rollup:sum", "direction:higher_is_better"], "$#,##0", "Sales"),
          "sales.orders": item("Orders", "Orders placed.", ["unit:count", "rollup:sum"], "#,##0"),
          "returns.orders": item("Returned orders", "Orders sent back.", ["unit:count", "rollup:sum"], "#,##0"),
          "sales.conversion": item("Conversion", "Visits that buy.", ["unit:rate", "direction:higher_is_better"], "0.0%"),
          "ops.net_sales": item("Net sales (ops)", "Not for this block.", [], null),
        };
        const wanted = [
          {dataset: "sales", metric: "net_sales"}, {dataset: "sales", metric: "orders"},
          {dataset: "returns", metric: "orders"}, {dataset: "sales", metric: "conversion"},
        ];
        const made = figuresOfDrawn(drawn, wanted);
        const fixed = {
          script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [],
          brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {},
          filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light",
          figures: made,
        };
        const root = createRootRoute();
        const Host = () => {
          const [figures, setFigures] = useState(made);
          window.restream = next => setFigures(next);
          return h(CustomFrame, {...fixed, figures});
        };
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: () => h(Host)});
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
    await expect.poll(() => said.has("done"), { timeout: 30_000 }).toBe(true);
    // Net sales now gets better as it falls: a rise is worse, though the
    // frame mounted when it was the other way round.
    await page.evaluate(() => {
      const again = (
        window as unknown as { restream: (figures: unknown) => void }
      ).restream;
      again({
        formats: { net_sales: "$#,##0", "sales.net_sales": "$#,##0" },
        meanings: {},
        metrics: {
          "sales.net_sales": {
            name: "Net sales",
            short_name: null,
            dataset: "sales",
            text: "Sales after returns.",
            format: "$#,##0",
            unit: "money",
            rollup: "sum",
            direction: "lower_is_better",
            adds_up: true,
          },
        },
      });
    });
    await expect
      .poll(() => said.has("streamed"), { timeout: 30_000 })
      .toBe(true);
    expect(JSON.parse(said.get("streamed") ?? "null")).toMatchObject({
      text: "+20.0%",
      tone: "worse",
    });
    expect(said.get("known")).toBe(
      JSON.stringify([
        "Net sales",
        "Sales",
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
          "short_name",
          "text",
          "unit",
        ],
      ]),
    );
    expect(said.get("qualified")).toBe(JSON.stringify("Net sales"));
    // A metric of a dataset the block does not list, one this reader was not
    // told of, and each name that is no plain name: nothing, and no reason.
    for (const name of [
      "hidden",
      "other",
      "proto",
      "path",
      "long",
      "number",
      "where",
      "empty",
    ])
      expect(said.get(name), name).toBe("undefined");
    // A bare name two datasets share is refused, naming the ways to ask.
    expect(said.get("shared")).toContain("refused");
    expect(said.get("shared")).toContain("sales.orders");
    expect(said.get("shared")).toContain("returns.orders");
    expect(said.get("sharedqualified")).toBe(
      JSON.stringify(["Orders", "Returned orders"]),
    );
    expect(said.get("meaning")).toBe(
      JSON.stringify({ name: "Net sales", text: "Sales after returns." }),
    );
    expect(JSON.parse(said.get("up") ?? "null")).toMatchObject({
      text: "+20.0%",
      arrow: "↑",
      tone: "better",
      flat: false,
    });
    expect(JSON.parse(said.get("down") ?? "null")).toMatchObject({
      text: "-20.0%",
      arrow: "↓",
      tone: "worse",
    });
    // 0.01% shows as zero, so it is flat and neither better nor worse.
    expect(JSON.parse(said.get("flat") ?? "null")).toMatchObject({
      tone: "neither",
      flat: true,
      arrow: "",
    });
    // A rate changes in points.
    expect(JSON.parse(said.get("rate") ?? "null")).toMatchObject({
      text: "+5.0 pp",
      tone: "better",
    });
    expect(said.get("none")).toBe(JSON.stringify([null, null, null]));
    // Nothing was asked of the network: the page read had said it all.
    const requested = await page.evaluate(
      (): unknown => Reflect.get(window, "requested") as unknown,
    );
    expect(
      (requested as string[]).filter((url) => url.includes("/metrics")),
    ).toEqual([]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
