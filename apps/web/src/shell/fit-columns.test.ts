import { expect, it } from "vitest";
import { columnsAway } from "./fit-columns";

it("gives up columns in order, only as many as the room needs, and keeps the rest", () => {
  const widths = [100, 80, 80, 80];
  expect(columnsAway(widths, 340, [2, 3])).toEqual([]);
  expect(columnsAway(widths, 339.6, [2, 3])).toEqual([]);
  expect(columnsAway(widths, 300, [2, 3])).toEqual([2]);
  expect(columnsAway(widths, 200, [2, 3])).toEqual([2, 3]);
  // The columns nobody may give up stay, whatever the room.
  expect(columnsAway(widths, 10, [2, 3])).toEqual([2, 3]);
  expect(columnsAway(widths, 10, [])).toEqual([]);
});
