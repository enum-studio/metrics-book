import { expect, it } from "vitest";
import { crossesBox, lastValueAt, placeEnds, zoomWindow } from "./line-ends";

const room = { top: 0, bottom: 288 };
// Every end here is a line that ends at the right edge: its label from 300 to
// 360 px, so labels are in each other's way unless a test moves them.
const end = (y: number, quiet = false, shown = true, left = 300) => ({
  y,
  left,
  right: left + 60,
  quiet,
  shown,
});

it("finds the last point that holds a value", () => {
  expect(lastValueAt([1, 2, 3])).toBe(2);
  expect(lastValueAt([1, null, 3, null, null])).toBe(2);
  expect(lastValueAt([null, null])).toBe(-1);
  expect(lastValueAt([])).toBe(-1);
  // A zero is a value.
  expect(lastValueAt([0])).toBe(0);
});

it.each([
  // A drag names the first and last point it shows.
  [{ batch: [{ startValue: 2, endValue: 5 }] }, 10, { first: 2, last: 5 }],
  // Reset zoom, and a window named in percent.
  [{ start: 0, end: 100 }, 10, { first: 0, last: 9 }],
  [{ start: 50, end: 80 }, 11, { first: 5, last: 8 }],
  // A window never reaches past the chart.
  [{ startValue: -3, endValue: 40 }, 10, { first: 0, last: 9 }],
  [{}, 10, null],
  [undefined, 10, null],
])("reads the window of %j", (event, points, expected) => {
  expect(zoomWindow(event, points)).toEqual(expected);
});

it("leaves a label where its dot is when nothing is near", () => {
  expect(placeEnds([end(40), end(120), end(200)], 15, 15, room)).toEqual([
    0, 0, 0,
  ]);
});

it("moves two labels that are too close the same distance apart", () => {
  expect(placeEnds([end(100), end(104)], 15, 15, room)).toEqual([-5.5, 5.5]);
  // At exactly one line apart, nothing moves.
  expect(placeEnds([end(100), end(115)], 15, 15, room)).toEqual([0, 0]);
});

it("keeps the order of the dots, whatever the order of the lines", () => {
  const offsets = placeEnds([end(110), end(100)], 15, 15, room);
  expect(offsets).toEqual([2.5, -2.5]);
});

it("drops the comparisons, then the later lines, never the first, when labels cannot stay near their dots", () => {
  const same = (...quiet: boolean[]) => quiet.map((each) => end(100, each));
  // Three at one height need the outer two a line away: just within reach.
  expect(placeEnds(same(false, false, false), 15, 15, room)).toEqual([
    -15, 0, 15,
  ]);
  // Four would need 22.5: the last line goes.
  expect(placeEnds(same(false, false, false, false), 15, 15, room)).toEqual([
    -15,
    0,
    15,
    null,
  ]);
  // The comparison goes before a later line.
  expect(placeEnds(same(false, true, false, false), 15, 15, room)).toEqual([
    -15,
    null,
    0,
    15,
  ]);
  // Comparisons go from the last: three fit.
  expect(
    placeEnds(same(false, true, true, true, true, true), 15, 15, room),
  ).toEqual([-15, 0, 15, null, null, null]);
  // Where a label may move only a little, the first line stands alone.
  expect(placeEnds(same(false, true, true), 15, 5, room)).toEqual([
    0,
    null,
    null,
  ]);
});

it("takes no room for a line that is not shown", () => {
  expect(placeEnds([end(100), end(100, false, false)], 15, 15, room)).toEqual([
    0,
    null,
  ]);
});

it("keeps a label inside the chart", () => {
  // A dot on the top edge: its label's middle is half a line down.
  expect(placeEnds([end(2)], 15, 15, room)).toEqual([5.5]);
  expect(placeEnds([end(286)], 15, 15, room)).toEqual([-5.5]);
  // Two at the top edge push down together.
  expect(placeEnds([end(0), end(0)], 15, 30, room)).toEqual([7.5, 22.5]);
  // When that is further than a label may move, the second is dropped.
  expect(placeEnds([end(0), end(0)], 15, 15, room)).toEqual([7.5, null]);
});

it("returns nothing for no lines", () => {
  expect(placeEnds([], 15, 15, room)).toEqual([]);
});

it("drops the label of the block that is furthest out, not the last one overall", () => {
  // Three at one height need the outer two a line away: the third is too far
  // for a reach of 7, and goes. The label at 200 collides with nothing, so it stays.
  expect(
    placeEnds([end(100), end(100), end(100), end(200)], 15, 7, room),
  ).toEqual([0, null, null, 0]);
  // Where it is the last line that has the far label, a close pair still loses its own.
  expect(placeEnds([end(200), end(100), end(100)], 15, 7, room)).toEqual([
    0,
    0,
    null,
  ]);
});

it("separates only labels whose boxes overlap sideways", () => {
  // A line that ends in the middle of the plot and one at the right edge are
  // at one height but nowhere near each other: neither moves.
  expect(
    placeEnds([end(100), end(100, true, true, 120)], 15, 15, room),
  ).toEqual([0, 0]);
  // Overlapping by a pixel is still in the way.
  expect(
    placeEnds([end(100), end(100, true, true, 359)], 15, 15, room),
  ).toEqual([-7.5, 7.5]);
  // The overlap may be through a third label.
  expect(
    placeEnds(
      [end(100), end(100, true, true, 250), end(100, true, true, 200)],
      15,
      15,
      room,
    ),
  ).toEqual([-15, 0, 15]);
});

it("writes no label for an end that would cover another line's stroke", () => {
  expect(
    placeEnds(
      [end(100), { ...end(100, true, true, 120), blocked: true }],
      15,
      15,
      room,
    ),
  ).toEqual([0, null]);
});

it("finds a stroke that crosses a label's box", () => {
  const box = { left: 100, right: 160, top: 90, bottom: 110 };
  // Through it, across a corner, along its edge, and inside it.
  expect(crossesBox([[90, 100, 170, 100]], box)).toBe(true);
  expect(crossesBox([[90, 120, 120, 80]], box)).toBe(true);
  expect(crossesBox([[100, 50, 100, 150]], box)).toBe(true);
  expect(crossesBox([[110, 95, 120, 105]], box)).toBe(true);
  // Beside it, above it, and short of it.
  expect(crossesBox([[170, 0, 170, 200]], box)).toBe(false);
  expect(crossesBox([[90, 80, 170, 80]], box)).toBe(false);
  expect(crossesBox([[0, 100, 99, 100]], box)).toBe(false);
  expect(crossesBox([], box)).toBe(false);
});

it("leaves the event's own batch as it was", () => {
  const batch = [
    { startValue: 1, endValue: 3 },
    { startValue: 2, endValue: 5 },
  ];
  expect(zoomWindow({ batch }, 10)).toEqual({ first: 2, last: 5 });
  expect(batch[0]).toEqual({ startValue: 1, endValue: 3 });
});
