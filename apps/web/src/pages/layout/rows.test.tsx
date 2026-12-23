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

it("keeps the filters one sideways strip on a phone, though the row says wrap", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: 375 < Number(/width < (\d+)px/u.exec(query)?.[1] ?? 0),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const page = moved();
  for (const row of page.layout_definition.widths.phone.top)
    row.scroll = "wrap";
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
  });
  expect(
    document.querySelector("fieldset")?.parentElement?.className,
  ).toContain("edge-strip");
});
