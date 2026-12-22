import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ClearFilters, Narrowed } from "../use-filters";
import { BlockEmpty } from "./state";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  document.body.replaceChildren();
});

function show(element: ReactElement) {
  act(() => {
    createRoot(document.body.appendChild(document.createElement("div"))).render(
      element,
    );
  });
  return document.body.querySelector("[data-empty-state]");
}

it("offers to clear the filters while the page is filtered", () => {
  const empty = show(
    <ClearFilters.Provider value={() => undefined}>
      <BlockEmpty filtered>No completed days in this period.</BlockEmpty>
    </ClearFilters.Provider>,
  );
  expect(empty?.querySelector("p")?.textContent).toBe(
    "No data for these filters",
  );
  expect(empty?.querySelector("button")?.textContent).toBe("Clear filters");
});

it("names the filters where they cannot be cleared, as in Present and a file", () => {
  const line = (children?: string) =>
    show(
      <Narrowed.Provider value={true}>
        <BlockEmpty filtered={children === undefined}>{children}</BlockEmpty>
      </Narrowed.Provider>,
    );
  expect(line()?.textContent).toBe("No data for these filters");
  expect(line()?.querySelector("button")).toBeNull();
  document.body.replaceChildren();
  // A line that the filters are not the reason for stays as it is.
  expect(line("No points to show")?.textContent).toBe("No points to show");
});

it.each([
  ["Nothing in this period", <BlockEmpty key="dated" filtered />],
  // The page's period leaves it alone, so the line does not blame the period.
  ["Nothing to show", <BlockEmpty key="undated" filtered dated={false} />],
  [
    "No completed days in this period.",
    <BlockEmpty key="own" filtered>
      No completed days in this period.
    </BlockEmpty>,
  ],
])("says one true line and draws no box: %s", (line, element) => {
  const empty = show(element);
  expect(empty?.textContent).toBe(line);
  expect(empty?.querySelector("button, h2")).toBeNull();
  expect(empty?.className).not.toMatch(/border|py-10/u);
});
