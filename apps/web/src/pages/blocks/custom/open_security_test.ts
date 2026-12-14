import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterEach, expect, it, vi } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { openLinkedPage } from "./bridge";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Calls at load, then from one click: a key that is no text, the key, and a
// second key. Each answer goes to the console, so the test runs nothing in
// the page first: Playwright's own calls carry a user gesture.
const SCRIPT = `
  const call = async (name, key) => {
    let answer = "opened";
    try { await Anfra.block.open(key); } catch (error) { answer = error.message; }
    console.log("open " + name + ": " + answer);
  };
  const button = document.createElement("button");
  button.textContent = "Open full profile";
  button.onclick = () => { void call("object", {page: "admin"}); void call("key", "A/B 50%"); void call("second", "other"); };
  document.body.append(button);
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
        import {createRootRoute, createRoute, createRouter, RouterProvider, useParams} from "@tanstack/react-router";
        import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
        import {PreviewFrame} from "/src/pages/preview-context.ts";
        const fixed = {script: ${JSON.stringify(SCRIPT)}, data: [], datasets: {}, actions: [], brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {link: "stores/[store]"}, filters: {input: {conditions: []}}, parameter: null, width: "full", theme: "light"};
        function Page() {
          const {_splat} = useParams({strict: false});
          return h("main", {"data-page": _splat}, _splat === "stores/list" ? h(CustomFrame, fixed) : "Profile");
        }
        const root = createRootRoute();
        const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: Page});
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
    await page.goBack();
    await page.locator("main[data-page='stores/list']").waitFor();
    expect(page.url()).toBe(list);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

it("opens nothing without a declared link, a key that is text, or a click of its own", () => {
  const opened: string[] = [];
  const open = (page: string) => opened.push(page);
  const activation = { isActive: true };
  vi.stubGlobal("navigator", { userActivation: activation });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    frames.push(callback),
  );
  const nextFrame = () => {
    frames.splice(0).forEach((callback) => {
      callback(0);
    });
  };
  const ask = (link: unknown, key: unknown) => {
    openLinkedPage(link, key, open);
  };

  expect(() => {
    ask(undefined, "A");
  }).toThrow("declares no link");
  for (const key of [
    undefined,
    null,
    "",
    {},
    ["A"],
    true,
    "A\nB",
    "A\u0000",
    "A".repeat(513),
  ])
    expect(() => {
      ask("stores/[store]", key);
    }, JSON.stringify(key)).toThrow("record's key");
  expect(opened).toEqual([]);

  // A key is one segment whatever it spells: no other page, host or query.
  const spelled = [
    ["../admin", "stores/..%2Fadmin"],
    ["//attacker.example", "stores/%2F%2Fattacker.example"],
    ["[store]/usage", "stores/[store]%2Fusage"],
    ["$&", "stores/$&"],
    [12, "stores/12"],
  ] as const;
  for (const [key, page] of spelled) {
    activation.isActive = true;
    ask("stores/[store]", key);
    expect(opened.at(-1)).toBe(page);
    // The same click opens nothing more, not even a frame later.
    nextFrame();
    expect(() => {
      ask("stores/[store]", "other");
    }).toThrow("user activation");
    activation.isActive = false;
    nextFrame();
    expect(() => {
      ask("stores/[store]", "other");
    }).toThrow("user activation");
  }
  expect(opened).toHaveLength(spelled.length);
});
