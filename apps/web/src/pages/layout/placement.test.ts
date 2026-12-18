import { expect, it } from "vitest";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../test-layouts";
import { placement } from "./placement";

it("places a standard page's filters above its title, with the buttons at their end", () => {
  const { parts, ...placed } = placement(STANDARD_LAYOUT);
  expect(placed).toEqual({
    fills: false,
    filtersFirst: true,
    oneBar: false,
    actionsWithFilters: true,
    tabsWithTitle: true,
    questionsBelow: true,
  });
  expect(parts.filters).toEqual({
    order: "period_first",
    name_when_stuck: true,
  });
});

it("puts a fill page's title, filters and buttons in one bar over a block that scrolls itself", () => {
  const { parts, ...placed } = placement(FILL_LAYOUT);
  expect(placed).toEqual({
    fills: true,
    filtersFirst: false,
    oneBar: true,
    actionsWithFilters: false,
    tabsWithTitle: true,
    questionsBelow: false,
  });
  expect(parts.filters.order).toBe("as_listed");
  expect(parts.title.facts).toBe("inline");
});
