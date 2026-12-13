import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderersOf } from "./pages/blocks/renderers";

// The boot script starts a page screen's code as the HTML arrives, from the
// build's list (vite.config.ts, pageCode), and the code of the renderers the
// carried definition's blocks use (pages/blocks/renderers.ts).

const CODE = {
  page: ["/assets/page-a1.js", "/assets/ui-b2.js", "/assets/usage-c3.css"],
  line: ["/assets/line-d4.js", "/assets/theme-e5.js"],
  markdown: ["/assets/markdown-f6.js"],
  custom: ["/assets/custom-g7.js"],
};

function list(code: unknown = CODE) {
  const element = document.createElement("script");
  element.type = "application/json";
  element.id = "mb-page-code";
  element.textContent = JSON.stringify(code);
  document.head.append(element);
}

function carry(path: string, blocks: unknown[]) {
  const element = document.createElement("script");
  element.type = "application/json";
  element.id = "mb-page";
  element.textContent = JSON.stringify({
    path,
    status: 200,
    answer: { filters: [], sections: [{ blocks }] },
  });
  document.body.append(element);
}

async function boot() {
  vi.resetModules();
  return await import("./boot");
}

const preloaded = () =>
  [...document.head.querySelectorAll("link")].map((link) => [
    link.rel,
    link.getAttribute("as"),
    link.getAttribute("href"),
    ...(link.hasAttribute("crossorigin")
      ? [link.getAttribute("crossorigin")]
      : []),
  ]);

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
});
afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("starts the page screen's code and the code its carried blocks draw with", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  list();
  carry("sales/overview", [
    { trend: {} },
    { table: {} },
    { trend: { draw: "step_chart" } },
  ]);
  await boot();
  expect(preloaded()).toEqual([
    ["modulepreload", null, "/assets/page-a1.js"],
    ["modulepreload", null, "/assets/ui-b2.js"],
    ["preload", "style", "/assets/usage-c3.css", ""],
    ["modulepreload", null, "/assets/line-d4.js"],
    ["modulepreload", null, "/assets/theme-e5.js"],
    ["modulepreload", null, "/assets/custom-g7.js"],
  ]);
});

it("sends the page's read at high priority before it starts any code", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  list();
  const element = document.createElement("script");
  element.type = "application/json";
  element.id = "mb-page";
  element.textContent = JSON.stringify({
    path: "sales/overview",
    status: 200,
    read: "{}",
    answer: { filters: [], sections: [{ blocks: [{ trend: {} }] }] },
  });
  document.body.append(element);
  const sent: [string, RequestInit | undefined, number][] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    sent.push([url, init, document.head.querySelectorAll("link").length]);
    return new Promise(() => undefined);
  });
  await boot();
  expect(sent).toHaveLength(1);
  const [url, init, linksBefore] = sent[0] ?? [];
  expect(url).toBe("/api/v1/pages/sales%2Foverview/read");
  expect(init?.priority).toBe("high");
  expect(linksBefore).toBe(0);
  expect(preloaded().map(([, , href]) => href)).toEqual([
    ...CODE.page,
    ...CODE.line,
  ]);
});

it("starts no renderer for a definition of another page, and nothing off a page", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  list();
  carry("sales/other", [{ prose: {} }]);
  await boot();
  expect(preloaded().map(([, , href]) => href)).toEqual(CODE.page);
  document.head.replaceChildren();
  window.history.replaceState(null, "", "/catalog");
  list();
  await boot();
  expect(preloaded()).toEqual([]);
});

it("starts only the build's own assets", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  list({
    page: [
      "/assets/page-a1.js",
      "https://example.com/assets/x.js",
      "/assets/../api/v1/me.js",
      "/api/v1/me",
      42,
    ],
  });
  await boot();
  expect(preloaded().map(([, , href]) => href)).toEqual(["/assets/page-a1.js"]);
});

it.each([
  [{ trend: {} }],
  [{ kpi_tiles: { sparkline: true } }],
  [{ kpi_tiles: { sparkline: false } }],
  [{ kpi_tiles: ["a"] }],
  [{ prose: {} }],
  [{ metric_card: {} }],
  [{ custom: {} }],
  [{ trend: { draw: "step_chart" } }],
  [{ kpi_tiles: { sparkline: true, draw: "tiles" } }],
  [{ table: {} }],
  [{ map: {} }],
])("names the code %j draws with as the app does", async (block) => {
  const { renderersOf: bootRenderersOf } = await boot();
  expect(bootRenderersOf(block)).toEqual(renderersOf(block));
});
