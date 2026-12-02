import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ClearFilters } from "../use-filters";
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

it("says what to change, not the title again, while the page is filtered", () => {
  const empty = show(
    <ClearFilters.Provider value={() => undefined}>
      <BlockEmpty filtered>No rows in this period.</BlockEmpty>
    </ClearFilters.Provider>,
  );
  expect(empty?.textContent).toContain("No data for these filters");
  expect(empty?.textContent).toContain(
    "Try other filter values, or clear the filters.",
  );
  expect(empty?.textContent).not.toContain("No rows in this period.");
  expect(empty?.querySelector("button")?.textContent).toBe("Clear filters");
});

it("gives the block's own reason when no filter is set", () => {
  const empty = show(<BlockEmpty filtered>No rows in this period.</BlockEmpty>);
  expect(empty?.textContent).toContain("Nothing to show");
  expect(empty?.textContent).toContain("No rows in this period.");
  expect(empty?.querySelector("button")).toBeNull();
});
