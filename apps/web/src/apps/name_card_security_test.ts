// @vitest-environment node
import { createServer, type Server } from "node:http";
import {
  chromium,
  type Browser,
  type Frame,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../shell/test-palettes";
import { startTestVite } from "../test-vite-server";

/*
 * The shell's half of `mb.metricName`: when our card over an app's frame
 * opens, when it closes and where it stands. Only a browser has a frame with
 * another origin, a top layer, a person's press and a size.
 */
const path = "/name-card";

/** The app: one name to press, and every message and answer it was sent. */
const APP = `<!doctype html><title>App</title><body style="margin:0">
<button id="units" style="position:absolute;left:20px;top:20px;width:80px;height:24px">Units</button>
<button id="plain" style="position:absolute;left:200px;top:300px">Plain</button>
<script>
  let port, last = 0;
  const waiting = new Map();
  window.heard = [];
  window.ask = (args) => new Promise((resolve) => {
    const id = ++last;
    waiting.set(id, resolve);
    port.postMessage({ id, call: "metricName", args });
  });
  const units = document.getElementById("units");
  units.addEventListener("click", () => {
    window.ask({ name: "units", state: "kept", box: { left: 20, top: 20, width: 80, height: 24 } });
  });
  addEventListener("message", ({ data, ports }) => {
    if (data?.type !== "mb.port") return;
    port = ports[0];
    port.onmessage = ({ data }) => {
      if (data.event === undefined) return waiting.get(data.id)?.(data);
      window.heard.push(data);
      if (data.event === "nameclosed" && data.value.back) units.focus();
    };
    window.ready = true;
  });
  parent.postMessage({ type: "mb.hello", contract: "trial-1" }, "*");
</script>`;

const APPS = [{ name: "purchasing", reads: ["stock"] }];
const ANSWERS: Record<string, unknown> = {
  "/api/v1/shell": {
    days: { today: "2026-11-24", through: "2026-11-23" },
    guides: [],
    guide_jobs: [],
    groups: [],
    apps: APPS,
    filters: [],
    exports: [],
    csv: true,
    ui: { enabled: true, sections: { off: [] }, links: {} },
  },
  "/api/v1/apps/purchasing/metrics": {
    metrics: [
      {
        dataset: "stock",
        name: "units",
        label: "Units",
        text: "What units means.",
        format: "#,##0",
        unit: null,
        direction: null,
      },
    ],
  },
};

let app: Server | undefined;
let origin = "";
let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  app = createServer((_, response) => {
    response.setHeader("content-type", "text/html");
    response.end(APP);
  });
  await new Promise<void>((resolve) => {
    app?.listen(0, "localhost", resolve);
  });
  const address = app.address();
  if (address === null || typeof address === "string")
    throw new Error("No port");
  origin = `http://localhost:${String(address.port)}`;
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/apps/name-card.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "name-card-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (Object.hasOwn(ANSWERS, url)) {
          response.setHeader("content-type", "application/json");
          response.setHeader("x-answered-for", "person:viewer:v1");
          response.end(JSON.stringify(ANSWERS[url]));
        } else if (url === path) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(path, html).then((page) => {
            response.end(page);
          }, next);
        } else next();
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
  app?.closeAllConnections();
  app?.close();
});

type Box = { left: number; top: number; width: number; height: number };
type Answer = { ok: boolean; value?: unknown; error?: { code: string } };
type AppWindow = typeof globalThis & {
  ready?: boolean;
  heard: { event: string; value: { back?: boolean } }[];
  ask: (args: unknown) => Promise<Answer>;
};

const NAME: Box = { left: 20, top: 20, width: 80, height: 24 };

async function open() {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  await page.goto(
    `${vite.origin}${path}?${new URLSearchParams({ origin }).toString()}`,
  );
  let frame: Frame | undefined;
  await expect
    .poll(
      async () => {
        frame = page.frames().find((each) => each.url().startsWith(origin));
        return await frame?.evaluate(
          () => (window as unknown as AppWindow).ready,
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  if (frame === undefined) throw new Error("No frame");
  return { page, frame };
}

const ask = (frame: Frame, state: "pointed" | "kept", box: Box = NAME) =>
  frame.evaluate((args) => (window as unknown as AppWindow).ask(args), {
    name: "units",
    state,
    box,
  });
const card = (page: Page) => page.locator("[data-explained]");
const stands = (page: Page, state: "pointed" | "kept") =>
  expect.poll(() => card(page).getAttribute("data-explained")).toBe(state);
const gone = (page: Page) => expect.poll(() => card(page).count()).toBe(0);
const pointed = async (page: Page, frame: Frame) => {
  expect(await ask(frame, "pointed")).toMatchObject({ value: true });
  await stands(page, "pointed");
};
/** The person's own press on the name in the app. */
const press = async (page: Page, frame: Frame) => {
  await frame.locator("#units").click();
  await stands(page, "kept");
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.activeElement?.getAttribute("data-explained"),
      ),
    )
    .toBe("kept");
};

it("draws the catalog's words, and closes them for a dialog or a panel of ours", async () => {
  const { page, frame } = await open();
  await pointed(page, frame);
  expect(await card(page).textContent()).toContain("What units means.");
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#ours")?.showModal();
  });
  await gone(page);
  expect(await ask(frame, "pointed")).toMatchObject({ value: false });
  await page.evaluate(() => {
    document.querySelector<HTMLDialogElement>("#ours")?.close();
  });
  await pointed(page, frame);
  // A panel is no dialog: the screen says it, and is drawn again.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>("#cover")?.click();
  });
  await gone(page);
  expect(await ask(frame, "pointed")).toMatchObject({ value: false });
  expect(await card(page).count()).toBe(0);
  await page.close();
}, 60_000);

it("keeps a pressed card when a pointer passes, and Escape gives the focus back to the element", async () => {
  const { page, frame } = await open();
  await press(page, frame);
  expect(await ask(frame, "pointed")).toMatchObject({ value: false });
  await stands(page, "kept");
  await page.keyboard.press("Escape");
  await gone(page);
  // The frame first, then the app's own element, which the app is asked to take.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName))
    .toBe("IFRAME");
  await expect
    .poll(() => frame.evaluate(() => (window as unknown as AppWindow).heard))
    .toContainEqual({ event: "nameclosed", value: { back: true } });
  await expect
    .poll(() => frame.evaluate(() => document.activeElement?.id))
    .toBe("units");
  await page.close();
}, 60_000);

it("closes on a scroll, on a hidden tab and as the frame changes its size", async () => {
  const { page, frame } = await open();
  await pointed(page, frame);
  await page.evaluate(() => {
    window.scrollTo(0, 60);
  });
  await gone(page);
  // The browser tells of a scroll a frame later, and a card shown before that would close.
  await page.evaluate(
    () =>
      new Promise<void>((told) => {
        window.addEventListener(
          "scroll",
          () => {
            requestAnimationFrame(() => {
              told();
            });
          },
          { once: true },
        );
        window.scrollTo(0, 0);
      }),
  );
  await pointed(page, frame);
  // No scroll and no resize of the window: the frame alone shrinks.
  await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>("#stage");
    if (stage !== null) stage.style.height = "300px";
  });
  await gone(page);
  await pointed(page, frame);
  // Something of ours is drawn above it, so the frame moves and keeps its size.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>("#push")?.click();
  });
  await gone(page);
  await pointed(page, frame);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await gone(page);
  expect(await ask(frame, "pointed")).toMatchObject({ value: false });
  await page.close();
}, 60_000);

it("clears the card once the frame holds another document", async () => {
  const { page, frame } = await open();
  await press(page, frame);
  await frame.evaluate(() => {
    location.href = "/next";
  });
  await gone(page);
  await page.close();
}, 60_000);

it("holds a box that reaches outside the frame within it, and takes none that lies outside", async () => {
  const { page, frame } = await open();
  const inside = async (box: Box) => {
    expect(await ask(frame, "pointed", box)).toMatchObject({ value: true });
    await stands(page, "pointed");
    const anchor = await page.locator(".explained-anchor").boundingBox();
    const around = await page.locator("iframe.app-frame").boundingBox();
    if (anchor === null || around === null) throw new Error("Nothing drawn");
    return {
      left: anchor.x - around.x,
      top: anchor.y - around.y,
      right: around.x + around.width - (anchor.x + anchor.width),
      bottom: around.y + around.height - (anchor.y + anchor.height),
    };
  };
  const past = await inside({ left: 560, top: 380, width: 900, height: 900 });
  expect(past.right).toBeCloseTo(0, 0);
  expect(past.bottom).toBeCloseTo(0, 0);
  const before = await inside({
    left: -300,
    top: -200,
    width: 400,
    height: 250,
  });
  expect(before.left).toBeCloseTo(0, 0);
  expect(before.top).toBeCloseTo(0, 0);
  expect(
    await ask(frame, "pointed", {
      left: 700,
      top: 20,
      width: 50,
      height: 20,
    }),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });
  await page.close();
}, 60_000);

it("leaves a hint of ours open for a pointed card, and closes it for a pressed one alone", async () => {
  const { page, frame } = await open();
  const hint = page.locator("[data-hint-text]");
  // The person is in the app, then rests the pointer on our (?).
  await frame.locator("#plain").click();
  await page.locator("[data-hint]").hover();
  await expect.poll(() => hint.count()).toBe(1);
  await ask(frame, "pointed");
  await gone(page);
  expect(await hint.count()).toBe(1);
  expect(await ask(frame, "kept")).toMatchObject({ value: true });
  await stands(page, "kept");
  await expect.poll(() => hint.count()).toBe(0);
  await page.close();
}, 60_000);
