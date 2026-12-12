import { afterEach, expect, it, vi } from "vitest";
import { appRoot, SHEET_WAIT_MS } from "./app-ready";

function sheet(href: string, loaded: boolean) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  Object.defineProperty(link, "sheet", {
    configurable: true,
    get: () => (loaded ? ({} as CSSStyleSheet) : null),
  });
  document.head.append(link);
  return link;
}

function root() {
  const element = document.createElement("div");
  element.id = "root";
  document.body.append(element);
  return element;
}

afterEach(() => {
  document.getElementById("root")?.remove();
  for (const link of document.head.querySelectorAll("link")) link.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("waits for #root while the document is still arriving", async () => {
  const state = vi
    .spyOn(document, "readyState", "get")
    .mockReturnValue("loading");
  let taken: HTMLElement | undefined;
  const ready = appRoot().then((element) => (taken = element));
  await Promise.resolve();
  expect(taken).toBeUndefined();
  const element = root();
  state.mockReturnValue("interactive");
  document.dispatchEvent(new Event("DOMContentLoaded"));
  expect(await ready).toBe(element);
});

it("draws once a loading style sheet is in", async () => {
  const element = root();
  const link = sheet("http://localhost/brand/look.css", false);
  let taken: HTMLElement | undefined;
  const ready = appRoot().then((found) => (taken = found));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(taken).toBeUndefined();
  link.dispatchEvent(new Event("load"));
  expect(await ready).toBe(element);
});

it("is not held back by a sheet that failed before the app ran", async () => {
  const element = root();
  sheet("http://localhost/brand/palette.css", false);
  vi.spyOn(performance, "getEntriesByName").mockImplementation((name) =>
    name === "http://localhost/brand/palette.css"
      ? [{} as PerformanceEntry]
      : [],
  );
  expect(await appRoot()).toBe(element);
});

it("waits at most a bounded time for a sheet that neither loads nor fails", async () => {
  vi.useFakeTimers();
  const element = root();
  sheet("http://localhost/brand/look.css", false);
  let taken: HTMLElement | undefined;
  const ready = appRoot().then((found) => (taken = found));
  await vi.advanceTimersByTimeAsync(SHEET_WAIT_MS - 1);
  expect(taken).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(await ready).toBe(element);
});
