import { expect, it } from "vitest";
import {
  waterfallChange,
  waterfallFormats,
  waterfallDifference,
  waterfallOf,
  waterfallPlot,
  waterfallRanges,
  waterfallRequests,
  waterfallRows,
  type WaterfallRanges,
} from "./waterfall.js";

const ref = (metric: string) => ({ dataset: "stock", metric });
const inputs = {
  count: ref("balance"),
  steps: [
    { terms: [ref("received")] },
    { label: "Removed", sign: -1, terms: [ref("sold"), ref("damaged")] },
  ],
};
const parsed = waterfallOf(inputs);
if (!parsed) throw new Error("Expected the stock waterfall to parse");
const spec = parsed;
const ranges: WaterfallRanges = {
  range: { start: "2026-04-01", end: "2026-04-30" },
  comparison: { start: "2026-03-01", end: "2026-03-31" },
};

it("uses each period’s actual preceding day and compares only completed days when asked", () => {
  const completed = { ...spec, completedDays: true };
  const requests = waterfallRequests(spec, ranges);
  expect(
    requests
      .filter(({ part }) => part.endsWith(":opening"))
      .map(({ range }) => range.start),
  ).toEqual(["2026-03-31", "2026-02-28"]);
  expect(waterfallRanges(completed, ranges)).toEqual(ranges);
  const live = {
    range: { start: "2026-04-01", end: "2026-04-16" },
    whole: { start: "2026-04-01", end: "2026-04-15" },
    comparison: { start: "2025-04-01", end: "2025-04-15" },
    through: "2026-04-15",
  };
  const { through: _, ...drawn } = live;
  // Today so far is drawn, and the change is of the complete days.
  expect(waterfallRanges(spec, live)).toEqual(drawn);
  // With `completed_days` the days drawn are the days compared.
  expect(waterfallRanges(completed, live)).toEqual({
    range: live.whole,
    comparison: live.comparison,
  });
  const soFar = {
    range: { start: "2026-04-01", end: "2026-04-01" },
    comparison: null,
    soFar: true,
    through: "2026-03-31",
  };
  expect(waterfallRanges(completed, soFar)).toBeNull();
  expect(waterfallRanges(spec, soFar)).toEqual({
    range: soFar.range,
    comparison: null,
  });
  expect(
    waterfallRanges({ ...spec, compare: false }, ranges)?.comparison,
  ).toBeNull();
  const alternative = waterfallRequests(
    { ...spec, start: ref("opening") },
    ranges,
  );
  expect(alternative[0]).toMatchObject({
    ref: ref("opening"),
    range: { start: "2026-04-01", end: "2026-04-01" },
  });
});

it("rejects missing terms or an unlabelled or malformed filter without dropping its restriction", () => {
  const term = {
    ...ref("sold"),
    where: [{ field: "shops.market", label: "Market", values: ["North"] }],
  };
  expect(waterfallOf({ ...inputs, steps: [{ terms: [term] }] })).toBeNull();
  expect(
    waterfallOf({
      ...inputs,
      steps: [{ label: "North", terms: [{ ...term, where: [] }] }],
    }),
  ).toBeNull();
  expect(waterfallOf({ ...inputs, steps: [{ terms: [] }] })).toBeNull();
  const filtered = waterfallOf({
    ...inputs,
    steps: [{ label: "North", terms: [term] }],
  });
  expect(filtered?.steps[0]?.terms[0]).toEqual(term);
});

function readRows(
  values: (number | string | null | undefined)[],
  options = spec,
) {
  const parts = new Map(
    waterfallRequests(options, ranges).map(({ part }, index) => [
      part,
      values[index],
    ]),
  );
  return waterfallRows(
    options,
    ranges,
    (part) => parts.get(part),
    (ref) => ref.metric,
  );
}

it("draws a signed sum and the unexplained amount at one scale", () => {
  const rows = readRows([3100, 3199, 210, 100, 10, 3000, 3000, 100, 100, 0]);
  expect(rows.map((row) => row.current)).toEqual([3100, 210, -110, -1, 3199]);
  expect(rows[3]?.comparison).toBe(0);
  const formats = waterfallFormats(
    { ...spec, start: ref("first") },
    rows,
    (item) => item.metric,
  );
  expect(formats).toEqual([
    "first",
    "received",
    "balance",
    "balance",
    "balance",
  ]);
  const plot = waterfallPlot(rows, "zoomed");
  expect(plot?.baseline).toBeGreaterThan(0);
  expect(plot?.bars.map((bar) => bar.to - bar.from)).toEqual([
    3100 - (plot?.baseline ?? 0),
    210,
    -110,
    -1,
    3199 - (plot?.baseline ?? 0),
  ]);
  expect(waterfallPlot(rows, "zero")?.bars.at(-1)).toEqual({
    from: 0,
    to: 3199,
  });
  expect(
    waterfallPlot(
      rows.filter((row) => row.kind !== "rest"),
      "zoomed",
    ),
  ).toBeNull();
  expect(waterfallChange(-110, -100)).toBe(0.1);
  expect(waterfallChange(-100, -100)).toBe(0);
  expect(waterfallChange(50, 0)).toBeNull();
});

it("keeps missing balances distinct from permitted empty movements and refused terms", () => {
  const missing = [null, 40, 40, 0, null, 0, 10, 10, 0, null];
  expect(waterfallPlot(readRows(missing), "zoomed")).toBeNull();
  const empty = readRows(missing, { ...spec, emptyStartZero: true });
  expect(empty.map((row) => row.current)).toEqual([0, 40, 0, 40]);
  expect(waterfallPlot(empty, "zoomed")?.baseline).toBe(0);
  const withheld = readRows([100, 120, 30, 5, undefined, 100, 121, 30, 10, 0]);
  expect(withheld[2]).toMatchObject({ current: null, withheld: true });
  expect(withheld.some((row) => row.kind === "rest")).toBe(false);
  expect(waterfallPlot(withheld, "zoomed")).toBeNull();
});

it("suppresses both derived outputs when one comparison input is unavailable", () => {
  for (const earlier of [
    [null, 100, 0, 0, 0],
    [100, null, 0, 0, 0],
    [100, 100, 0, undefined, 0],
  ]) {
    const rows = readRows([100, 102, 0, 0, 0, ...earlier]);
    expect(rows.some((row) => row.kind === "rest")).toBe(false);
    expect(waterfallPlot(rows, "zoomed")).toBeNull();
  }
});

it("keeps one unit on a large balance and zooms entirely negative balances", () => {
  const opening = "1000000000000000.00";
  const closing = "1000000000000000.01";
  const exact = readRows([opening, closing, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(exact[0]?.current).toBe(opening);
  expect(exact.at(-1)?.current).toBe(closing);
  expect(Number(exact.find((row) => row.kind === "rest")?.current)).toBe(0.01);
  expect(Number(waterfallDifference(closing, opening))).toBe(0.01);
  expect(waterfallPlot(exact, "zoomed")).toBeNull();
  const large = 1_000_000_000_000_000;
  const rows = readRows([large, large + 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(rows.find((row) => row.kind === "rest")?.current).toBe(1);
  const negative = readRows([-10000, -9998, 2, 0, 0, 0, 0, 0, 0, 0]);
  expect(waterfallPlot(negative, "zoomed")).toMatchObject({
    baseline: -10002,
    high: -9998,
  });
  expect(waterfallPlot(negative, "zero")).toMatchObject({
    baseline: 0,
    high: 0,
  });
});

it("keeps negative and flat balances in view without manufacturing decimal movements", () => {
  const falling = readRows([5, -2, 0, 6, 1, 1, 1, 0, 0, 0]);
  expect(waterfallPlot(falling, "zoomed")).toMatchObject({
    low: -2,
    high: 5,
    baseline: 0,
  });
  const flat = readRows([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(waterfallPlot(flat, "zero")).toMatchObject({
    low: 0,
    high: 1,
    baseline: 0,
  });
  const decimal = readRows([0.1, 0.3, 0.2, 0, 0, 0, 0, 0, 0, 0]);
  expect(decimal.some((row) => row.kind === "rest")).toBe(false);
  expect(waterfallPlot(decimal, "zoomed")).not.toBeNull();
});

it("sets the comparison against the complete days, and shows today so far", () => {
  const running: WaterfallRanges = {
    range: { start: "2026-04-01", end: "2026-04-16" },
    whole: { start: "2026-04-01", end: "2026-04-15" },
    comparison: { start: "2026-03-01", end: "2026-03-15" },
  };
  const one = { ...spec, steps: spec.steps.slice(0, 1) };
  const values: Record<string, [number, number, number]> = {
    // Opening, closing and the received step, for each period.
    current: [100, 160, 60],
    whole: [100, 150, 50],
    comparison: [80, 120, 40],
  };
  const rows = waterfallRows(
    one,
    running,
    (part) => {
      const [, period = "", name] = part.split(":");
      const [opening, closing, received] = values[period] ?? [];
      return name === "opening"
        ? opening
        : name === "closing"
          ? closing
          : received;
    },
    (ref) => ref.metric,
  );
  const received = rows.find((row) => row.kind === "step");
  expect(received).toMatchObject({ current: 60, base: 50, comparison: 40 });
  expect(rows.at(-1)).toMatchObject({
    current: 160,
    base: 150,
    comparison: 120,
  });
});
