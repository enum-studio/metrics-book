import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

// The ecommerce template's walk between sales figures is the project's own
// block. These prove its shape, not any figure: a row for each step with its
// name, bar and number, totals in the current colour, and the comparison needed
// for what moved sales.
const script = readFileSync(
  fileURLToPath(import.meta.url).replace(
    /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
    "templates/ecommerce/blocks/net_sales_walk.js",
  ),
  "utf8",
);

const points = (values: number[]) =>
  values.map((value, index) => ({
    date: `2026-${String(index + 1).padStart(2, "0")}-01`,
    value,
  }));
const entry = (label: string, current: number[], previous: number[]) => ({
  label,
  format: "[$€]#,##0",
  current: points(current),
  previous: points(previous),
});

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function draw(
  entries: ReturnType<typeof entry>[],
  filters = { period: "year_to_date", compare: "prior_year" },
) {
  vi.stubGlobal("Anfra", {
    block: { data: entries, filters, inputs: { grain: "month" } },
  });
  runInThisContext(`(() => {\n${script}\n})();`);
}

const gross = () => [
  entry("Gross", [100, 100], [90, 90]),
  entry("Markdowns", [10, 10], [9, 9]),
  entry("Discount codes", [5, 5], [4, 4]),
  entry("Before refunds", [85, 85], [77, 77]),
  entry("Refunds", [5, 5], [4, 4]),
  entry("Net", [80, 80], [73, 73]),
];
const moved = (previous = [70, 70]) => [
  entry("Net", [80, 80], previous),
  entry(
    "Orders",
    [20, 20],
    previous.map(() => 18),
  ),
  entry(
    "Before refunds",
    [85, 85],
    previous.map((value) => value + 5),
  ),
  entry(
    "Refunds",
    [5, 5],
    previous.map(() => 5),
  ),
];
const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[role='row']")].map((row) => {
    const bar = row.querySelector<HTMLElement>(".bar");
    return {
      name: row.querySelector("[role='rowheader']")?.textContent,
      number: row.querySelector(".value")?.textContent,
      fill: bar?.dataset.fill,
      cut: bar?.dataset.cut !== undefined,
      from: Number.parseFloat(bar?.style.left ?? ""),
      to:
        Number.parseFloat(bar?.style.left ?? "") +
        Number.parseFloat(bar?.style.width ?? ""),
      number_at: Number.parseFloat(
        row.querySelector<HTMLElement>(".value")?.style.left ?? "",
      ),
    };
  });

it("draws a row for each step from gross to net, each from where the last ended", () => {
  draw(gross());
  const drawn = rows();
  expect(drawn.map(({ name }) => name)).toEqual([
    "Gross",
    "Markdowns",
    "Discount codes",
    "Before refunds",
    "Refunds",
    "Net",
  ]);
  expect(drawn.map(({ fill }) => fill)).toEqual([
    "total",
    "less",
    "less",
    "total",
    "less",
    "total",
  ]);
  expect(drawn.map(({ number }) => number?.startsWith("−"))).toEqual([
    false,
    true,
    true,
    false,
    true,
    false,
  ]);
  // Totals start at nothing; each step off them ends where the next one starts.
  for (const total of [0, 3, 5]) expect(drawn[total]?.from).toBe(0);
  expect(drawn.some(({ cut }) => cut)).toBe(false);
  expect(drawn[1]?.to).toBeCloseTo(drawn[0]?.to ?? Number.NaN);
  expect(drawn[2]?.to).toBeCloseTo(drawn[1]?.from ?? Number.NaN);
  expect(drawn[3]?.to).toBeCloseTo(drawn[2]?.from ?? Number.NaN);
  expect(drawn[5]?.to).toBeCloseTo(drawn[4]?.from ?? Number.NaN);
  // Every number stands at the end of its own bar.
  for (const each of drawn) expect(each.number_at).toBeCloseTo(each.to);
});

it("walks from last year's net sales to this year's, better and worse only on a step", () => {
  draw(moved());
  const drawn = rows();
  expect(drawn.map(({ name }) => name)).toEqual([
    "Last year",
    "Orders",
    "Average order value",
    "Refunds",
    "This year",
  ]);
  expect(drawn[0]?.fill).toBe("total");
  expect(drawn[4]?.fill).toBe("total");
  for (const { fill } of drawn.slice(1, 4))
    expect(["better", "worse"]).toContain(fill);
  expect(drawn[1]?.from).toBeCloseTo(drawn[0]?.to ?? Number.NaN);
  // Where a total is cut short so the steps can be seen, its bar says so.
  expect(drawn[0]?.cut).toBe(drawn[4]?.cut);
  // No sentence over or under the drawing: the first and last rows say it.
  expect(document.querySelector("p, figcaption")).toBeNull();
});

it("cuts the totals short when the steps would be slivers beside them", () => {
  draw(moved([79, 79]));
  expect(rows().map(({ cut }) => cut)).toEqual([
    true,
    false,
    false,
    false,
    true,
  ]);
  expect(
    rows()
      .flatMap(({ from, to }) => [from, to])
      .every((at) => at >= -0.001 && at <= 100.001),
  ).toBe(true);
});

it("names the two periods as the page's trends do", () => {
  draw(moved(), { period: "last_30_days", compare: "prior_period" });
  expect(rows()[0]?.name).toBe("Previous period");
  expect(rows()[4]?.name).toBe("This period");
});

it("asks for a comparison when none is chosen", () => {
  draw(
    moved().map((each) => ({ ...each, previous: [] as typeof each.previous })),
  );
  expect(rows()).toHaveLength(0);
  expect(document.querySelector("p")?.textContent).toMatch(/comparison/u);
});
