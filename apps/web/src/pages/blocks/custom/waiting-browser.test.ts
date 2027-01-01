import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// What a reader sees while a drawing's own questions are on their way: its
// outline, never an empty box, and in words that a limit holds them back.

/** Asks `count` questions, as the script of an entity's page does, and draws once they answer. */
const asks = (count: number, before = "") => `
  ${before}
  const app = Anfra.createApp({ title: "Store" });
  for (let at = 0; at < ${String(count)}; at += 1)
    app.createQuery("q" + at, { dataset: "shop", aql: "explore { measures { net_sales } } // " + at });
  app.execute().then((run) => {
    const query = Object.values(app.queries)[0];
    if (query.state === "success") {
      const drawing = document.createElement("p");
      drawing.textContent = "Drawn";
      document.body.append(drawing);
    }
  });
`;
const SCRIPTS: Record<string, string> = {
  asks: asks(12),
  // An empty card is what stood there for 40 seconds: no drawing yet.
  shell: asks(
    2,
    `const card = document.createElement("div");
     card.style.cssText = "height:200px;border:1px solid";
     document.body.append(card);`,
  ),
  own: asks(
    2,
    `const own = document.createElement("div");
     own.className = "mb-loading";
     document.body.append(own);`,
  ),
  title: asks(
    2,
    `const title = document.createElement("h3");
     title.textContent = "Store 12";
     document.body.append(title);`,
  ),
  quiet: `document.body.dataset.ready = "yes";`,
};

const fixture = `<!doctype html><body><div id="root"></div><script type="module">
  import "/src/styles.css";
  import {createElement as h, useState} from "react";
  import {createRoot} from "react-dom/client";
  import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
  import {createRootRoute, createRoute, createRouter, RouterProvider} from "@tanstack/react-router";
  import {CustomFrame} from "/src/pages/blocks/custom/index.tsx";
  import {PreviewFrame} from "/src/pages/preview-context.ts";
  const scripts = ${JSON.stringify(SCRIPTS).replaceAll("<", "\\u003c")};
  const filters = {input: {conditions: [], filters: [], sorts: [], dateDrills: []}};
  const steady = {
    data: [], datasets: {shop: {id: 1, name: "shop", data_models: [], metrics: [{name: "net_sales", type: "number"}]}}, actions: [], filters,
    brand: ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, inputs: {height: 300, block: "custom"},
    parameter: null, width: "full", theme: "light",
  };
  function Panel() {
    const [open, set] = useState(location.pathname.split("/").at(-1));
    window.point = set;
    // The panel of a map: each point's page is its own.
    return open === "" ? null : h("div", {"data-block": "custom"}, h(CustomFrame, {...steady, key: open, script: scripts[open.split("-")[0]]}));
  }
  const root = createRootRoute();
  const pages = createRoute({getParentRoute: () => root, path: "/pages/$", component: Panel});
  createRoot(document.getElementById("root")).render(h(QueryClientProvider, {client: new QueryClient()}, h(PreviewFrame.Provider, {value: "/drawing"}, h(RouterProvider, {router: createRouter({routeTree: root.addChildren([pages])})}))));
</script>`;

/** How the api answers each question, set by each test. */
let answer: (asked: number) => { status: number; retry?: number } | "never";
let asked = 0;
let vite: Awaited<ReturnType<typeof startTestVite>>;
let browser: Browser;
beforeAll(async () => {
  vite = await startTestVite({
    name: "waiting-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/drawing") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/pages/")) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(url, fixture).then((text) => {
            response.end(text);
          }, next);
        } else if (url === "/api/v1/query") {
          asked += 1;
          const given = answer(asked);
          if (given === "never") return;
          response.statusCode = given.status;
          response.setHeader("content-type", "application/json");
          if (given.retry !== undefined)
            response.setHeader("retry-after", String(given.retry));
          response.end(
            JSON.stringify(
              given.status === 200
                ? {
                    columns: [],
                    result: { fields: [], records: [] },
                    next_cursor: null,
                    result_id: "r1",
                  }
                : { error: "rate_limited", message: "Rate limited." },
            ),
          );
        } else next();
      });
    },
  });
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await vite.close();
});

async function open(script: string, answers: typeof answer): Promise<Page> {
  asked = 0;
  answer = answers;
  const page = await browser.newPage();
  await page.goto(`${vite.origin}/pages/${script}`);
  return page;
}
const outline = (page: Page) =>
  page.locator("[data-over-frame] [data-skeleton]");
const busy = (page: Page) => page.locator("[data-busy]");
const drawing = (page: Page) =>
  page.frameLocator("[data-block] > iframe").frameLocator("iframe");

it("holds the drawing's place with its outline until it shows something", async () => {
  const page = await open("asks", () => "never");
  await outline(page).waitFor();
  // In the frame's own place and size, and taking no room of its own.
  const [cover, frame] = await Promise.all([
    outline(page).boundingBox(),
    page.locator("[data-block] > iframe").boundingBox(),
  ]);
  expect(cover).toEqual(frame);
  expect(frame?.height).toBe(300);
  expect(await outline(page).getByText("Loading the drawing").count()).toBe(1);
  expect(await busy(page).count()).toBe(0);
  await page.close();
  const answered = await open("asks", () => ({ status: 200 }));
  await drawing(answered).getByText("Drawn").waitFor();
  await outline(answered).waitFor({ state: "detached" });
  expect(await answered.locator("[data-block] > iframe").boundingBox()).toEqual(
    frame,
  );
  await answered.close();
});

it.each([
  ["an empty card", "shell", true],
  ["a loading shape of its own", "own", false],
  ["words", "title", false],
])(
  "counts %s as the drawing's first sight or not, while its questions wait",
  async (_, script, covered) => {
    const page = await open(script, () => "never");
    await expect.poll(() => asked).toBe(2);
    if (covered) {
      await page.waitForTimeout(500);
      expect(await outline(page).count()).toBe(1);
    } else {
      await outline(page).waitFor({ state: "detached" });
      // The frame still counts as waiting, for the page and an export.
      expect(
        await page
          .locator("[data-block] > iframe")
          .getAttribute("data-custom-settled"),
      ).toBe("pending");
    }
    await page.close();
  },
);

it("takes the outline off a drawing that shows nothing a reader sees, once it has run", async () => {
  const page = await open("quiet", () => "never");
  await page.locator('iframe[data-custom-settled="passed"]').waitFor();
  await outline(page).waitFor({ state: "detached" });
  await page.close();
});

it("says within two seconds that a limit holds the questions, then draws", async () => {
  const page = await open("asks", (count) =>
    count <= 12 ? { status: 429, retry: 3 } : { status: 200 },
  );
  await busy(page).waitFor({ timeout: 2000 });
  expect(await busy(page).textContent()).toMatch(
    /Busy, trying again in [123] seconds?\./u,
  );
  expect(await outline(page).count()).toBe(1);
  await drawing(page).getByText("Drawn").waitFor();
  await busy(page).waitFor({ state: "detached" });
  await outline(page).waitFor({ state: "detached" });
  expect(asked).toBe(24);
  await page.close();
});

it("gives way to the failure box and its Try again when the last try is refused too", async () => {
  let reopened = false;
  const page = await open("asks", () =>
    reopened ? { status: 200 } : { status: 429, retry: 1 },
  );
  const failure = page.getByRole("alert");
  await failure.waitFor();
  expect(await failure.textContent()).toContain("Rate limited.");
  expect(await outline(page).count()).toBe(0);
  expect(await page.locator("[data-block] > iframe").isVisible()).toBe(false);
  reopened = true;
  await failure.getByRole("button", { name: "Try again" }).click();
  await drawing(page).getByText("Drawn").waitFor();
  expect(await failure.count()).toBe(0);
  await page.close();
});

it("keeps what a drawing shows when the limit refuses the rest, and offers to ask again", async () => {
  let reopened = false;
  const page = await open("title", () =>
    reopened ? { status: 200 } : { status: 429, retry: 1 },
  );
  await busy(page).waitFor();
  expect(await outline(page).count()).toBe(0);
  const line = page.locator("[data-unanswered]");
  await line.waitFor();
  expect(await drawing(page).getByText("Store 12").isVisible()).toBe(true);
  reopened = true;
  await line.getByRole("button", { name: "Try again" }).click();
  await drawing(page).getByText("Drawn").waitFor();
  expect(await line.count()).toBe(0);
  await page.close();
});

it("asks nothing more for a point the reader has left", async () => {
  const page = await open("asks-1", () => ({ status: 429, retry: 2 }));
  await busy(page).waitFor();
  expect(asked).toBe(12);
  // Another point, whose own questions all answer at once, then none.
  answer = () => ({ status: 200 });
  await page.evaluate(() => {
    (Reflect.get(window, "point") as (name: string) => void)("asks-2");
  });
  await drawing(page).getByText("Drawn").waitFor();
  expect(await busy(page).count()).toBe(0);
  await page.evaluate(() => {
    (Reflect.get(window, "point") as (name: string) => void)("");
  });
  await page.waitForTimeout(3000);
  expect(asked).toBe(24);
  await page.close();
});
