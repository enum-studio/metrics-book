import { act, lazy, StrictMode, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageFailureNotices } from "../failures";
import { PreviewIdentity } from "../preview-context";
import { previewRoot } from "../preview-root";
import { pageSettled } from "../settled";
import { BlockBoundary, codeGone } from "./block-boundary";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** Fails for each market named here. */
let broken: string[] = [];
function Chart({ market }: { market: string }) {
  if (broken.includes(market)) throw new Error("The chart stopped");
  return <p data-chart>{market}</p>;
}
const client = new QueryClient();
function show(children: ReactNode) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const drawn = root;
  act(() => {
    drawn.render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <PageFailureNotices>
            {children}
            <p data-other>The next block</p>
          </PageFailureNotices>
        </QueryClientProvider>
      </StrictMode>,
    );
  });
}
beforeEach(() => {
  root = undefined;
});
const block = (market: string) => (
  <BlockBoundary asked={[{ market }]}>
    <Chart market={market} />
  </BlockBoundary>
);
const one = (selector: string) => document.querySelector(selector);
const press = () => {
  act(() => {
    one("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

it("keeps a fault to its block, says so once, and draws again on Try again", () => {
  broken = ["Denmark"];
  show(block("Denmark"));
  expect(one("[data-other]")).not.toBeNull();
  expect(one("[data-block-unavailable]")?.textContent).toBe(
    "Not available right now",
  );
  expect(one("[data-page-failure]")?.textContent).toContain(
    "Part of this page couldn't be drawn",
  );
  expect(one("button")?.textContent).toBe("Try again");
  // The browser's console hears of it, as it did from the router.
  expect(logged).toHaveBeenCalled();
  expect(pageSettled(client)).toBe("failed");
  press();
  expect(one("[data-chart]")).toBeNull();
  broken = [];
  press();
  expect(one("[data-chart]")?.textContent).toBe("Denmark");
  expect(one("[data-page-failure]")).toBeNull();
});

it("draws again once the filters change, and not for an equal answer", () => {
  broken = ["Denmark", "Norway"];
  show(block("Denmark"));
  broken = ["Norway"];
  show(block("Denmark"));
  expect(one("[data-block-unavailable]")).not.toBeNull();
  show(block("Sweden"));
  expect(one("[data-chart]")?.textContent).toBe("Sweden");
  // A change that breaks it stops there, and the next one clears it.
  show(block("Norway"));
  expect(one("[data-block-unavailable]")).not.toBeNull();
  show(block("Denmark"));
  expect(one("[data-chart]")?.textContent).toBe("Denmark");
});

it("offers a reload where the chart's own code is gone", async () => {
  const Gone = lazy(() =>
    Promise.reject<{ default: () => null }>(
      new TypeError(
        "Failed to fetch dynamically imported module: https://bi.example.com/assets/line-1.js",
      ),
    ),
  );
  show(
    <BlockBoundary asked={null}>
      <Suspense fallback={<p>Loading</p>}>
        <Gone />
      </Suspense>
    </BlockBoundary>,
  );
  await act(() => Promise.resolve());
  expect(one("[data-other]")).not.toBeNull();
  expect(one("[data-block-unavailable]")).not.toBeNull();
  expect(one("button")?.textContent).toBe("Reload the page");
});

it.each([
  ["Failed to fetch dynamically imported module: /assets/a.js", true],
  ["error loading dynamically imported module: /assets/a.js", true],
  ["Importing a module script failed.", true],
  ["Unable to preload CSS for /assets/a.css", true],
  ["Cannot read properties of undefined (reading 'length')", false],
])("knows code that did not load by each browser's words: %s", (said, gone) => {
  expect(codeGone(new Error(said))).toBe(gone);
});

it("lets the fault through the renderer's own root, so the export fails", async () => {
  broken = ["Denmark"];
  const preview = previewRoot(client, () => (
    <PreviewIdentity.Provider value="person">
      {block("Denmark")}
    </PreviewIdentity.Provider>
  ));
  await preview.router.load();
  // What no boundary catches is a page error, which fails the file.
  expect(() => {
    show(preview.element);
  }).toThrow("The chart stopped");
  expect(one("[data-block-unavailable]")).toBeNull();
});
