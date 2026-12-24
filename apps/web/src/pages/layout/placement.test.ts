import { expect, it } from "vitest";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../test-layouts";
import { partsOf, placement, rowOf, type Placement } from "./placement";

/** The rows by name, each with its parts group by group. */
const drawn = ({ rows }: Placement) =>
  rows.map(({ name, start, middle, end }) => [name, start, middle, end]);
const lines = (placed: Placement) => placed.lines.map(({ name }) => name);

it("places a standard page's filters above its title, with the buttons at their end", () => {
  const placed = placement(STANDARD_LAYOUT);
  expect(drawn(placed)).toEqual([
    ["controls", ["filters", "views"], [], ["freshness", "actions"]],
    ["heading", ["title", "tabs"], [], []],
  ]);
  expect(placed).toMatchObject({
    fills: false,
    bar: false,
    filtersFirst: true,
    questionsBelow: true,
    saveInTopBar: false,
    head: { name: "heading", classes: undefined },
    lines: [],
  });
  expect(rowOf(placed.rows, "filters")).toMatchObject({
    classes: undefined,
    sticky: true,
    sideways: false,
  });
  const phone = placement(STANDARD_LAYOUT, "phone");
  expect(rowOf(phone.rows, "filters")?.sideways).toBe(true);
  expect(phone.saveInTopBar).toBe(true);
  expect(placed.settings.filters).toEqual({
    period_first: true,
    name_when_stuck: true,
    class: [],
  });
});

it("puts a fill page's title, filters and buttons in one bar over a block that scrolls itself", () => {
  const placed = placement(FILL_LAYOUT);
  expect(drawn(placed)).toEqual([
    ["bar", ["title", "tabs"], ["filters", "views", "freshness"], ["actions"]],
  ]);
  expect(placed).toMatchObject({
    fills: true,
    bar: true,
    filtersFirst: false,
    questionsBelow: false,
    saveInTopBar: false,
  });
  // `mb-bar` is the bar itself, not a class of the row's own.
  expect(placed.head).toMatchObject({ name: "bar", classes: undefined });
  expect(placed.settings.filters.period_first).toBe(false);
  expect(placed.settings.title.facts).toBe("inline");
});

it("takes the tabs' row under a narrow standard page's title into its header", () => {
  for (const width of ["tablet", "phone"] as const) {
    const placed = placement(STANDARD_LAYOUT, width);
    expect([lines(placed), placed.filtersFirst]).toEqual([["tabs"], true]);
  }
});

it("keeps a narrow fill page's tabs and filters in its one bar", () => {
  const placed = placement(FILL_LAYOUT, "phone");
  expect([placed.bar, lines(placed)]).toEqual([true, ["tabs", "controls"]]);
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
  expect(placed.rows.map(({ name }) => name)).toEqual([
    "heading",
    "controls",
    "tabs",
  ]);
  expect(lines(placed)).toEqual([]);
  expect(placed.filtersFirst).toBe(false);
});

it("draws one bar for the rows of class mb-bar, and no bar without it", () => {
  const plain = structuredClone(FILL_LAYOUT);
  for (const row of plain.widths.phone.top) row.class = [];
  const placed = placement(plain, "phone");
  expect([placed.bar, lines(placed)]).toEqual([false, ["tabs"]]);
});

it("puts every part no row holds in one, and never the tabs above the title", () => {
  const without = structuredClone(STANDARD_LAYOUT);
  const [controls, heading] = without.widths.desktop.top;
  if (controls === undefined || heading === undefined) throw new Error("rows");
  heading.start = ["title"];
  const noTabs = placement(without);
  expect(noTabs.rows.map(partsOf)).toEqual([
    ["filters", "views", "freshness", "actions"],
    ["title"],
    ["tabs"],
  ]);
  controls.start = ["views"];
  controls.end = ["freshness"];
  const neither = placement(without);
  // The buttons end the title's row, and the tabs come before the filters.
  expect(neither.rows.map(partsOf)).toEqual([
    ["views", "freshness"],
    ["title", "actions"],
    ["tabs"],
    ["filters"],
  ]);
  expect(neither.filtersFirst).toBe(false);
});

it("finds the page's own actions one place, whatever a layout does with the buttons", () => {
  expect(placement(STANDARD_LAYOUT).own).toBeUndefined();
  const { desktop } = STANDARD_LAYOUT.widths;
  const apart = (end: (typeof desktop.top)[number]["end"]) =>
    placement({
      ...STANDARD_LAYOUT,
      widths: {
        ...STANDARD_LAYOUT.widths,
        desktop: {
          ...desktop,
          top: desktop.top.map((row) =>
            row.end.includes("actions") ? { ...row, end } : row,
          ),
        },
      },
    }).own;
  // Not in Save's box, which takes no room where the top bar has Save.
  expect(apart(["actions.save", "actions.export"])).toBe("actions.export");
  expect(apart(["actions.save"])).toBe("actions.save");
});
