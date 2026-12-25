import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterEach, expect, it, vi } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { pageOpener } from "./bridge";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Calls at load, then from one click: a key that is no text, the key, and a
// second key. Each answer goes to the console, so the test runs nothing in
// the page first: Playwright's own calls carry a user gesture.
const SCRIPT = `
  const call = async (name, key, page) => {
    let answer = "opened";
    try { await Anfra.block.open(key, page); } catch (error) { answer = error.message; }
    console.log("open " + name + ": " + answer);
  };
  const button = document.createElement("button");
  button.textContent = "Open full profile";
  button.onclick = () => { void call("object", {page: "admin"}); void call("key", "A/B 50%"); void call("second", "other"); };
  const member = document.createElement("button");
  member.textContent = "Open member";
  member.onclick = () => { void call("member", "M 1", "people/[member]"); };
  const other = document.createElement("button");
  other.textContent = "Open admin";
  other.onclick = () => { void call("undeclared", "A", "admin"); };
  document.body.append(button, member, other);
  void call("load", "A/B 50%");
`;

it("opens the declared entity page at its own address from one click, keeping the filters, and Back returns", async () => {
  const vite = await startTestVite({
    name: "open-page-test",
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
        import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
        import {createRootRoute, createRoute, createRouter, RouterProvider, useParams} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        const fixed = {script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [], brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {link: "stores/[store]", links: ["people/[member]"]}, filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light"};
        function Page() {
          const {_splat} = useParams({strict: false});
          return h("main", {"data-page": _splat}, _splat === "stores/list" ? h(CustomFrame, fixed) : "Profile");
        }
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: Page});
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
    const said: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("open ")) said.push(message.text());
    });
    const atLoad = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("open load: "),
    });
    const list = `${vite.origin}/pages/stores/list?country=DK`;
    await page.goto(list);
    await atLoad;
    expect(said).toEqual([
      "open load: Opening a page requires transient user activation on the page",
    ]);
    expect(page.url()).toBe(list);

    // A page the file does not declare opens nothing, from a click.
    const refused = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("open undeclared: "),
    });
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Open admin" })
      .click();
    expect((await refused).text()).toBe(
      "open undeclared: This page is not declared on the block",
    );
    expect(page.url()).toBe(list);

    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Open full profile" })
      .click();
    const opened = page.locator("main:not([data-page='stores/list'])");
    await opened.waitFor();
    // One segment for the key, encoded once by the router.
    expect(await opened.getAttribute("data-page")).toBe("stores/A%2FB 50%25");
    const address = new URL(page.url());
    expect(address.origin).toBe(vite.origin);
    expect(decodeURIComponent(address.pathname)).toBe(
      "/pages/stores/A%2FB 50%25",
    );
    expect(address.search).toBe("?country=DK");
    // Back draws the list anew, and its call at load says so too. Heard here,
    // that message cannot pass for the reloaded drawing's below: a click looked
    // for before the drawing is there is a press held as it arrives, which
    // opens nothing.
    const redrawn = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("open load: "),
    });
    await page.goBack();
    await redrawn;
    await page.locator("main[data-page='stores/list']").waitFor();
    expect(page.url()).toBe(list);

    // A second declared page opens the same way, from its own click.
    const reloaded = page.waitForEvent("console", {
      predicate: (message) => message.text().startsWith("open load: "),
    });
    await page.goto(list);
    await reloaded;
    await page
      .frameLocator("iframe")
      .frameLocator("iframe")
      .getByRole("button", { name: "Open member" })
      .click();
    await page.locator("main:not([data-page='stores/list'])").waitFor();
    expect(await page.locator("main").first().getAttribute("data-page")).toBe(
      "people/M 1",
    );
    expect(new URL(page.url()).search).toBe("?country=DK");
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

it("opens nothing without a declared link, a key that is text or a recent click, and one page at a time", async () => {
  const opened: string[] = [];
  let arrive: () => void = () => undefined;
  const open = (page: string) => {
    opened.push(page);
    return new Promise<void>((resolve) => {
      arrive = resolve;
    });
  };
  const activation = { isActive: true };
  vi.stubGlobal("navigator", { userActivation: activation });

  for (const link of [undefined, null, ["stores/[store]"]])
    await expect(pageOpener(link, open)("A")).rejects.toThrow(
      "declares no link",
    );
  const ask = pageOpener("stores/[store]", open);
  for (const key of [
    undefined,
    null,
    "",
    ".",
    "..",
    {},
    ["A"],
    true,
    "A\nB",
    "A\u0000",
    "A".repeat(513),
  ])
    await expect(ask(key), JSON.stringify(key)).rejects.toThrow("record's key");
  activation.isActive = false;
  await expect(ask("A")).rejects.toThrow("user activation");
  expect(opened).toEqual([]);

  // A key is one segment whatever it spells: no other folder, host or query.
  // Each new click opens the next page, however soon it comes.
  activation.isActive = true;
  const spelled = [
    ["../admin", "stores/..%2Fadmin"],
    ["//attacker.example", "stores/%2F%2Fattacker.example"],
    ["[store]/usage", "stores/[store]%2Fusage"],
    ["$&", "stores/$&"],
    ["...", "stores/..."],
    [12, "stores/12"],
  ] as const;
  for (const [key, page] of spelled) {
    const opening = ask(key);
    expect(opened.at(-1)).toBe(page);
    await expect(ask("other")).rejects.toThrow("already opening");
    arrive();
    await opening;
  }
  expect(opened).toHaveLength(spelled.length);

  // More pages: only a page the file declares, written exactly as declared.
  // Nothing else is opened: not another folder, a host, a query or a type.
  opened.length = 0;
  const both = pageOpener("stores/[store]", open, ["people/[member]", 7, null]);
  for (const page of [
    "admin",
    "people/[member]/usage",
    "people/[Member]",
    " people/[member]",
    "people/[member]?x=1",
    "https://attacker.example/[member]",
    "//attacker.example",
    "[member]",
    "7",
    7,
    null,
    {},
    ["people/[member]"],
    "",
  ])
    await expect(
      both({ key: "A", page }),
      JSON.stringify(page),
    ).rejects.toThrow("not declared");
  // Any other shape is a key, and a key that is no text is refused.
  for (const request of [
    { key: "A", page: "people/[member]", more: 1 },
    { key: "A" },
    { page: "people/[member]" },
  ])
    await expect(both(request)).rejects.toThrow("record's key");
  expect(opened).toEqual([]);
  // The key rules hold for a named page, and so does the click.
  for (const key of [undefined, null, "", "..", "A\nB", "A".repeat(513), {}])
    await expect(both({ key, page: "people/[member]" })).rejects.toThrow(
      "record's key",
    );
  activation.isActive = false;
  await expect(both({ key: "A", page: "people/[member]" })).rejects.toThrow(
    "user activation",
  );
  activation.isActive = true;
  expect(opened).toEqual([]);
  const named = both({ key: "../admin", page: "people/[member]" });
  expect(opened).toEqual(["people/..%2Fadmin"]);
  await expect(both("other")).rejects.toThrow("already opening");
  arrive();
  await named;
  // A bare key still opens link, and the declared link may be named too.
  const bare = both("A");
  expect(opened.at(-1)).toBe("stores/A");
  arrive();
  await bare;
  const same = both({ key: "A", page: "stores/[store]" });
  expect(opened.at(-1)).toBe("stores/A");
  arrive();
  await same;

  // With no link, a bare key has no page to open; a named one still does.
  const only = pageOpener(undefined, open, ["people/[member]"]);
  await expect(only("A")).rejects.toThrow("Name which linked page");
  const chosen = only({ key: "A", page: "people/[member]" });
  expect(opened.at(-1)).toBe("people/A");
  arrive();
  await chosen;
  // Pages that are not a list of text declare nothing.
  for (const links of [
    undefined,
    null,
    "people/[member]",
    { 0: "people/[member]" },
    [1],
    [],
  ])
    await expect(
      pageOpener(undefined, open, links)({ key: "A", page: "people/[member]" }),
    ).rejects.toThrow("declares no link");
});
