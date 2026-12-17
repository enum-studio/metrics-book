import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

// The app as the report screen draws it. It saves and opens at load, then from
// a click.
const APP = `<!doctype html><body><script>
  const call = async (name, run) => {
    let answer = "done";
    try { await run(); } catch (error) { answer = error.message; }
    console.log("app " + name + ": " + answer);
  };
  const save = () => mb.action("add_note", {entity_key: "P-1", fields: {}});
  const button = document.createElement("button");
  button.textContent = "Save";
  button.onclick = () => { void call("save", save); };
  const refused = document.createElement("button");
  refused.textContent = "Save what the api refuses";
  refused.onclick = () => { void call("refused", () => mb.action("add_note", {entity_key: "P-2", fields: {}})); };
  document.body.append(button, refused);
  void call("load save", save);
  void call("load open", () => mb.open("A"));
</script>`;

// The screen is drawn from a click on the host page, as a move in the app is.
const PAGE = `<!doctype html><body><button id="go">Open the report</button><div id="root"></div><script type="module">
  import {createElement} from "react";
  import {createRoot} from "react-dom/client";
  import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
  import {createMemoryHistory, createRootRoute, createRouter, RouterProvider} from "@tanstack/react-router";
  import {ReportFrame} from "/src/reports/report.tsx";
  const client = new QueryClient({defaultOptions: {queries: {queryFn: () => new Promise(() => {})}}});
  client.setQueryData(["me"], {kind: new URL(location.href).searchParams.get("kind"), id: "reader"});
  // The shell is read before any page opens, so the frame is drawn on the
  // click, as it is in the app, and the click's gesture is still live then.
  client.setQueryData(["pages", "shell"], {groups: [], filters: [], value_names: {}});
  const calls = {actions: [{name: "add_note", label: "Add note", confirm: false}], link: "stores/[store]"};
  const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
  const route = createRootRoute({component: () => createElement(ReportFrame, {html: ${JSON.stringify(APP).replaceAll("<", "\\u003c")}, brand, datasets: DATASETS, title: "App", calls})});
  const DATASETS = {};
  const router = createRouter({routeTree: route, history: createMemoryHistory({initialEntries: ["/"]})});
  document.getElementById("go").onclick = () => {
    createRoot(document.getElementById("root")).render(
      createElement(QueryClientProvider, {client}, createElement(RouterProvider, {router})));
  };
</script>`;

it("saves and opens nothing on the click that brought the person to the app, and saves for a signed-in person alone", async () => {
  const posted: string[] = [];
  const vite = await startTestVite({
    name: "report-calls-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const html = (body: string) => {
          response.setHeader("content-type", "text/html");
          response.end(body);
        };
        if (request.url?.startsWith("/api/v1/actions/")) {
          let body = "";
          request.on("data", (chunk: Buffer) => (body += chunk.toString()));
          const url = request.url;
          request.on("end", () => {
            posted.push(url);
            response.setHeader("content-type", "application/json");
            if (body.includes("P-2")) {
              response.statusCode = 400;
              response.end(
                JSON.stringify({
                  code: "fields",
                  message: "A note needs text.",
                }),
              );
            } else response.end(JSON.stringify({ record_id: "note" }));
          });
        } else if (request.url === "/report-frame") {
          html("<!doctype html><body>");
        } else if (request.url?.startsWith("/report-calls-test")) {
          void server
            .transformIndexHtml("/report-calls-test", PAGE)
            .then(html, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const open = async (kind: string) => {
      const page = await launched.newPage();
      const said: string[] = [];
      page.on("console", (message) => {
        if (message.text().startsWith("app ")) said.push(message.text());
      });
      await page.goto(`${vite.origin}/report-calls-test?kind=${kind}`);
      await page.getByRole("button", { name: "Open the report" }).click();
      const heard = async (...expected: string[]) => {
        await expect
          .poll(() => [...said].sort(), { timeout: 15_000 })
          .toEqual([...expected].sort());
        said.length = 0;
      };
      const save = (name = "Save") =>
        page
          .locator("iframe")
          .contentFrame()
          .locator("iframe")
          .contentFrame()
          .getByRole("button", { name, exact: true })
          .click();
      return { page, heard, save };
    };

    const person = await open("person");
    await person.heard(
      "app load open: Opening a page requires transient user activation on the page",
      "app load save: This action requires transient user activation on the page",
    );
    expect(posted).toEqual([]);
    // Their own clicks are refused while the click that brought them can still
    // be live, and no longer: clicking on does not keep the refusal alive.
    await person.page.waitForTimeout(1_500);
    await person.save();
    await person.heard(
      "app save: This action requires transient user activation on the page",
    );
    expect(posted).toEqual([]);
    await person.page.waitForTimeout(4_000);
    await person.save();
    await person.heard("app save: done");
    expect(posted).toEqual(["/api/v1/actions/add_note"]);
    // A save the api refuses tells the script why.
    await person.page.waitForTimeout(5_500);
    await person.save("Save what the api refuses");
    await person.heard("app refused: A note needs text.");

    const anonymous = await open("anonymous");
    await anonymous.heard(
      "app load open: Opening a page requires transient user activation on the page",
      "app load save: This action is not declared for this app",
    );
    await anonymous.page.waitForTimeout(5_500);
    await anonymous.save();
    await anonymous.heard("app save: This action is not declared for this app");
    expect(posted).toHaveLength(2);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);
