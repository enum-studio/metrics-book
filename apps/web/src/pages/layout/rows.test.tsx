/** The top of a page is drawn from its layout's rows, at the window's width. */
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "../data";
import { STANDARD_LAYOUT } from "../test-layouts";
import { close, openAt, PAGE } from "../test-open";

afterEach(close);

/** A standard page whose desktop takes the filters under the title. */
const moved = (): Page => {
  const layout_definition = structuredClone(STANDARD_LAYOUT);
  layout_definition.widths.desktop.top.reverse();
  return {
    ...PAGE,
    layout_definition,
    sections: [{ title: "Trend", blocks: [{ prose: { text: "One" } }] }],
  };
};

/** Whether the filters come before the title on the page. */
const filtersFirst = () => {
  const filters = document.querySelector("fieldset");
  const title = document.querySelector("h1");
  if (filters === null || title === null) throw new Error("not drawn");
  return Boolean(
    filters.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
};

it("draws each width's rows, and again as the window is resized", async () => {
  let window_ = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: window_ < Number(/width < (\d+)px/u.exec(query)?.[1] ?? 0),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, moved());
  });
  expect(filtersFirst()).toBe(false);
  for (const [width, first] of [
    [768, true],
    [375, true],
    [1920, false],
  ] as const) {
    window_ = width;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(filtersFirst()).toBe(first);
  }
});

it("draws the filters' row by its groups, and freshness in a row of its own", async () => {
  const layout_definition = structuredClone(STANDARD_LAYOUT);
  const [controls] = layout_definition.widths.desktop.top;
  if (controls === undefined) throw new Error("rows");
  controls.start = ["actions"];
  controls.end = ["filters"];
  layout_definition.widths.desktop.top.push({
    ...controls,
    row: "age",
    class: ["quiet"],
    start: ["freshness"],
    end: [],
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      layout_definition,
      data_freshness: {
        complete: true,
        transformed_at: null,
        inputs: [
          {
            node_id: "dlt_source:shopify.orders",
            label: "Shopify orders",
            loaded_at: "2026-11-24T10:00:00Z",
            source_updated_at: "2026-11-24T09:30:00Z",
            behind: false,
          },
        ],
      },
    });
  });
  const bar = document.querySelector("fieldset");
  const end = bar?.querySelector("[data-filter-end]");
  const buttons = bar?.querySelector(".filter-actions");
  if (!end || !buttons) throw new Error("not drawn");
  expect(buttons.parentElement).toBe(bar);
  expect(end.contains(buttons)).toBe(false);
  expect(bar?.querySelector(".fresh")).toBeNull();
  const row = document.querySelector('[data-mb-row="age"]');
  expect(row?.classList.contains("quiet")).toBe(true);
  expect(row?.querySelector(".fresh")).not.toBeNull();
});
