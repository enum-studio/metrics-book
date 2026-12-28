// @vitest-environment node
import { createServer, type Server } from "node:http";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

/*
 * An app's screen in a real browser: only there does the page's own policy
 * block a frame, does a document that goes take its port with it, and does
 * anything have a size.
 */
const path = "/app-page-test";
const LABEL = "Purchasing and suppliers";
/** Past the ten seconds an app has to say hello (frame.tsx). */
const SILENT_MS = 11_000;

/**
 * The app: /orders greets as it loads, /late after its load, /silent never.
 * /slow is /orders with a picture that never comes, so it never has loaded, and
 * /unsaid is the same. /orders and /slow say that they leave, as the package does.
 */
const appPage = (at: string) => {
  const greet = `
    addEventListener("message", ({data, ports}) => {
      if (data?.type !== "mb.port") return;
      window.port = ports[0];
      ${/^\/(orders|slow)/.test(at) ? 'addEventListener("pagehide", () => ports[0].postMessage({event: "leaving"}));' : ""}
      ports[0].postMessage({id: 1, call: "title", args: new URLSearchParams(location.search).get("title") ?? "Order 17"});
    });
    const greet = () => parent.postMessage({type: "mb.hello", contract: "trial-1"}, "*");`;
  const when = at.startsWith("/late")
    ? 'addEventListener("load", () => setTimeout(greet, 200));'
    : "greet();";
  return `<!doctype html><title>App</title><body style="margin:0;background:#cde">
    <script>${at.startsWith("/silent") ? "" : greet + when}</script>
    <a id="silent" href="/silent">On</a>${/^\/(slow|unsaid)/.test(at) ? '<img src="/never.png">' : ""}</body>`;
};

let app: Server | undefined;
let origin = "";
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
/** Chromium has the `close` event of a MessagePort, and keeps it behind this flag. */
let telling: Browser | undefined;
/** What the page's policy lets it frame, by how many times it was loaded. */
let framed: (load: number) => string = () => "*";
let loads = 0;

beforeAll(async () => {
  app = createServer((request, response) => {
    if (request.url === "/never.png") return;
    response.setHeader("content-type", "text/html");
    response.end(appPage(request.url ?? "/"));
  });
  await new Promise<void>((resolve) => {
    app?.listen(0, "localhost", resolve);
  });
  const address = app.address();
  if (address === null || typeof address === "string")
    throw new Error("No port");
  origin = `http://localhost:${String(address.port)}`;
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/apps/app-page.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "app-page-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== path) {
          next();
          return;
        }
        loads += 1;
        response.setHeader("content-type", "text/html");
        response.setHeader(
          "content-security-policy",
          `frame-src ${framed(loads)}`,
        );
        void server.transformIndexHtml(path, html).then((page) => {
          response.end(page);
        }, next);
      });
    },
  });
  [browser, telling] = await Promise.all([
    chromium.launch(),
    chromium.launch({
      args: ["--enable-blink-features=MessagePortCloseEvent"],
    }),
  ]);
}, 60_000);
afterAll(async () => {
  await Promise.all([browser?.close(), telling?.close()]);
  await vite?.close();
  app?.closeAllConnections();
  app?.close();
});

async function open(
  at = "/orders",
  [width, height]: readonly [number, number] = [1280, 800],
  {
    before = () => Promise.resolve(),
    inset = "none",
    by = browser,
  }: {
    before?: (page: Page) => Promise<unknown>;
    /** `components.page.inset`: "none" is the sample look's own. */
    inset?: "normal" | "none";
    by?: Browser | undefined;
  } = {},
) {
  if (!by || !vite) throw new Error("No browser");
  loads = 0;
  const page = await by.newPage({ viewport: { width, height } });
  await before(page);
  const asked = new URLSearchParams({ origin, at, inset });
  // /slow and /unsaid never finish loading, and the page around them may not.
  await page.goto(`${vite.origin}${path}?${asked.toString()}`, {
    waitUntil: "domcontentloaded",
  });
  return page;
}
const heading = (page: Page) => page.locator("#main h1").textContent();

it("loads the page again once for an app its policy does not name yet, and opens it", async () => {
  framed = (load) => (load === 1 ? "'self'" : `'self' ${origin}`);
  const page = await open();
  await expect.poll(() => heading(page)).toBe(`${LABEL} / Order 17`);
  expect(loads).toBe(2);
  expect(await page.locator("#main [role=alert]").count()).toBe(0);
  await page.close();
}, 60_000);

it("says so when the fresh policy does not name the app either, and never goes round", async () => {
  framed = () => "'self'";
  const page = await open();
  const said = page.locator("#main [role=alert]");
  await expect
    .poll(() => said.locator("h2").textContent())
    .toBe(`This page may not show ${LABEL}`);
  await page.waitForTimeout(1_000);
  expect(loads).toBe(2);
  // The person may ask for it, and is told the same without a second round.
  await said.getByRole("button", { name: "Reload the page" }).click();
  await expect.poll(() => loads).toBe(3);
  await said.waitFor();
  await page.waitForTimeout(1_000);
  expect(loads).toBe(3);
  await page.close();
}, 60_000);

/** The app's page goes to one that says nothing, and what it said of itself goes with it. */
async function goesSilent(page: Page) {
  await expect.poll(() => heading(page)).toBe(`${LABEL} / Order 17`);
  await page.frameLocator("iframe.app-frame").locator("#silent").click();
  await expect.poll(() => heading(page)).toBe(LABEL);
  await expect
    .poll(() => page.locator(".app-cover").textContent())
    .toContain(`Loading ${LABEL}`);
  await page.close();
}

it("takes the port and the title from a page once it has gone to one that says nothing", async () => {
  framed = () => `'self' ${origin}`;
  await goesSilent(await open("/orders"));
}, 60_000);

it("takes the title from a page that somebody leaves before it has loaded", async () => {
  framed = () => `'self' ${origin}`;
  await goesSilent(await open("/slow"));
}, 60_000);

// The known limit, not a wish: a page without the package that is left early and
// does not say so looks from outside like one that has just loaded. Once
// Chromium reports a closed port without a flag, the limit and this test go.
it("keeps the title of a page that is left before it has loaded and does not say so, until the load after", async () => {
  framed = () => `'self' ${origin}`;
  const page = await open("/unsaid");
  await expect.poll(() => heading(page)).toBe(`${LABEL} / Order 17`);
  const link = page.frameLocator("iframe.app-frame").locator("#silent");
  await link.click();
  await expect
    .poll(() => page.frames().map((each) => each.url()))
    .toContain(`${origin}/silent`);
  await page
    .frames()
    .find((each) => each.url() === `${origin}/silent`)
    ?.waitForLoadState("load");
  await page.waitForTimeout(500);
  expect(await heading(page)).toBe(`${LABEL} / Order 17`);
  await link.click();
  await expect.poll(() => heading(page)).toBe(LABEL);
  await page.close();
}, 60_000);

it("takes the port from a page that greeted late, once it has gone to one that says nothing", async () => {
  framed = () => `'self' ${origin}`;
  // The contract asks for a hello before the load ends. After it, only the
  // closed port tells, so only a browser that reports one.
  await goesSilent(await open("/late", undefined, { by: telling }));
}, 60_000);

/** The sheet, the frame or what stands in its place, and whether a name is cut. */
const layout = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const found = document.querySelector(selector);
      if (found === null) throw new Error(`No ${selector}`);
      const { left, right, bottom } = found.getBoundingClientRect();
      return { left, right, bottom };
    };
    const sheet = document.querySelector(".page-sheet");
    if (sheet === null) throw new Error("No sheet");
    const { borderTopLeftRadius, overflow } = getComputedStyle(sheet);
    return {
      sheet: box(".page-sheet"),
      stage: box(".app-stage"),
      frame: box("iframe.app-frame"),
      rounded: borderTopLeftRadius !== "0px" && overflow === "clip",
      cut: [
        ...document.querySelectorAll(
          ".app-name, [data-topbar-section] > span:first-child",
        ),
      ]
        .filter((each) => each.getBoundingClientRect().width > 1)
        .some((each) => each.scrollWidth > each.clientWidth),
      sideways:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });

it.each([
  [1920, 1080, "normal"],
  [1280, 800, "normal"],
  [1280, 800, "none"],
  [768, 1024, "normal"],
  [375, 812, "normal"],
] as const)(
  "stands in the sheet of every other screen at %i by %i with inset %s, edge to edge, and cuts no name",
  async (width, height, inset) => {
    framed = () => `'self' ${origin}`;
    // A project whose look has no inset has no sheet around any screen.
    const wide = width >= 1024 && inset === "normal";
    const long = encodeURIComponent(
      "An order with a very long name ".repeat(9),
    );
    const open_ = await open(`/orders?title=${long}`, [width, height], {
      inset,
    });
    await expect.poll(() => heading(open_)).toContain("An order with");
    const silent = await open("/silent", [width, height], {
      before: (page) => page.clock.install(),
      inset,
    });
    await silent.locator("iframe.app-frame").waitFor();
    await silent.clock.fastForward(SILENT_MS);
    await silent.locator("#main [role=alert]").waitFor();
    for (const page of [open_, silent]) {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const { sheet, stage, frame, rounded, cut, sideways } =
        await layout(page);
      for (const inside of [stage, frame]) {
        expect(inside.left).toBeCloseTo(sheet.left, 0);
        expect(inside.right).toBeCloseTo(sheet.right, 0);
        expect(inside.bottom).toBeCloseTo(sheet.bottom, 0);
      }
      expect(width - sheet.right).toBeCloseTo(wide ? 8 : 0, 0);
      expect(height - sheet.bottom).toBeCloseTo(wide ? 8 : 0, 0);
      expect(rounded).toBe(wide);
      expect(sideways).toBe(0);
      // On a phone the bar holds a logo and four buttons beside it.
      if (width > 375) expect(cut).toBe(false);
    }
    await open_.close();
    await silent.close();
  },
  60_000,
);

it("says that an app is silent as large as it says that one can't be opened", async () => {
  framed = () => `'self' ${origin}`;
  const silent = await open("/silent", [1280, 800], {
    before: (page) => page.clock.install(),
  });
  await silent.locator("iframe.app-frame").waitFor();
  await silent.clock.fastForward(SILENT_MS);
  // An address that leaves the app opens none.
  const refused = await open("/orders%2f..%2f..%2fadmin");
  const look = (page: Page, title: string, button: string) =>
    page.evaluate(
      ([title = "", button = ""]) => {
        const styles = (selector: string) => {
          const found = document.querySelector(selector);
          if (found === null) throw new Error(`No ${selector}`);
          const { fontSize, fontWeight, height, marginTop } =
            getComputedStyle(found);
          return { fontSize, fontWeight, height, marginTop };
        };
        return [styles(title), styles(button)];
      },
      [title, button],
    );
  await silent.locator("#main [role=alert]").waitFor();
  await refused.locator("#main h1").waitFor();
  expect(
    await look(
      silent,
      "#main [role=alert] h2",
      "#main [role=alert] .mb-button",
    ),
  ).toEqual(await look(refused, "#main h1", "#main .mb-button"));
  await silent.close();
  await refused.close();
}, 60_000);
