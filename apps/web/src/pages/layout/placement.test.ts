import { expect, it } from "vitest";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../test-layouts";
import { placement } from "./placement";

it("places a standard page's filters above its title, with the buttons at their end", () => {
  const { parts, rows, groups, beside, extras, ...placed } =
    placement(STANDARD_LAYOUT);
  expect(groups).toEqual({
    start: ["filters", "views"],
    middle: [],
    end: ["freshness", "actions"],
  });
  expect([beside, extras]).toEqual([{ before: [], after: [] }, {}]);
  expect(placed).toEqual({
    fills: false,
    order: ["filters", "head", "tabs"],
    bar: false,
    filtersFirst: true,
    filtersInHead: false,
    actionsWithFilters: true,
    tabs: "beside",
    questionsBelow: true,
    saveInTopBar: false,
  });
  expect(rows.filters).toEqual({
    name: "controls",
    classes: undefined,
    sticky: true,
    sideways: false,
  });
  expect(placement(STANDARD_LAYOUT, "phone").rows.filters?.sideways).toBe(true);
  expect(placement(STANDARD_LAYOUT, "phone").saveInTopBar).toBe(true);
  expect(parts.filters).toEqual({
    order: "period_first",
    name_when_stuck: true,
  });
});

it("puts a fill page's title, filters and buttons in one bar over a block that scrolls itself", () => {
  const { parts, rows, groups, beside, extras, ...placed } =
    placement(FILL_LAYOUT);
  // A header draws its parts its own way, whatever their groups.
  expect([groups, beside, extras]).toEqual([
    undefined,
    { before: [], after: [] },
    {},
  ]);
  expect(placed).toEqual({
    fills: true,
    order: ["head", "tabs", "filters"],
    bar: true,
    filtersFirst: false,
    filtersInHead: true,
    actionsWithFilters: false,
    tabs: "beside",
    questionsBelow: false,
    saveInTopBar: false,
  });
  // `mb-bar` is the bar itself, not a class of the row's own.
  expect(rows.head).toMatchObject({ name: "bar", classes: undefined });
  expect(parts.filters.order).toBe("as_listed");
  expect(parts.title.facts).toBe("inline");
});

it("puts the tabs of a narrow standard page on the line under the title", () => {
  for (const width of ["tablet", "phone"] as const) {
    const placed = placement(STANDARD_LAYOUT, width);
    expect([placed.tabs, placed.filtersFirst]).toEqual(["under", true]);
  }
});

it("keeps a narrow fill page's tabs and filters in its one bar", () => {
  const placed = placement(FILL_LAYOUT, "phone");
  expect(placed.tabs).toBe("under");
  expect([placed.bar, placed.filtersInHead]).toEqual([true, true]);
  expect(placed.actionsWithFilters).toBe(false);
});

it("follows a layout that moves the filters under the title and the tabs apart", () => {
  const moved = structuredClone(STANDARD_LAYOUT);
  const [controls, heading] = moved.widths.desktop.top;
  if (controls === undefined || heading === undefined) throw new Error("rows");
  heading.start = ["title"];
  heading.end = ["actions"];
  controls.end = ["freshness"];
  moved.widths.desktop.top = [
    heading,
    controls,
    { ...heading, row: "tabs", start: ["tabs"], end: [] },
  ];
  const placed = placement(moved);
  expect(placed.order).toEqual(["head", "filters", "tabs"]);
  expect(placed.tabs).toBe("apart");
  expect(placed.filtersFirst).toBe(false);
  expect(placed.actionsWithFilters).toBe(false);
});

it("draws one bar for the rows of class mb-bar, and no bar without it", () => {
  const plain = structuredClone(FILL_LAYOUT);
  for (const row of plain.widths.phone.top) row.class = [];
  const placed = placement(plain, "phone");
  expect([placed.bar, placed.filtersInHead]).toEqual([false, false]);
});

it("puts tabs and filters that no row holds after the title", () => {
  const without = structuredClone(STANDARD_LAYOUT);
  const [controls, heading] = without.widths.desktop.top;
  if (controls === undefined || heading === undefined) throw new Error("rows");
  heading.start = ["title"];
  const noTabs = placement(without);
  expect(noTabs.order).toEqual(["filters", "head", "tabs"]);
  expect(noTabs.tabs).toBe("apart");
  controls.start = ["views"];
  controls.end = ["freshness"];
  const neither = placement(without);
  expect(neither.order).toEqual(["head", "tabs", "filters"]);
  expect([neither.filtersFirst, neither.filtersInHead]).toEqual([false, false]);
  expect(neither.actionsWithFilters).toBe(false);
});

it("rows views and freshness apart where a layout does: beside the title, or on their own", () => {
  const moved = structuredClone(STANDARD_LAYOUT);
  const [controls, heading] = moved.widths.desktop.top;
  if (controls === undefined || heading === undefined) throw new Error("rows");
  controls.start = ["views"];
  controls.middle = [];
  controls.end = ["actions", "filters"];
  expect(placement(moved).groups).toEqual({
    start: ["views"],
    middle: [],
    end: ["actions", "filters"],
  });
  controls.start = [];
  controls.end = ["filters", "actions"];
  heading.end = ["views"];
  moved.widths.desktop.top.push({
    ...heading,
    row: "age",
    start: ["freshness"],
    end: [],
  });
  const placed = placement(moved);
  expect(placed.beside).toEqual({ before: [], after: ["views"] });
  expect(placed.extras.freshness).toMatchObject({
    row: { name: "age" },
    parts: ["freshness"],
  });
  expect(placed.order).toEqual(["filters", "head", "tabs", "freshness"]);
});
