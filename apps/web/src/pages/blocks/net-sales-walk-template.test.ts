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

/** A metric as `kpi_tiles` hands it to a drawing: the period's total and the comparison's. */
const entry = (label: string, value: number, comparison: number | null) => ({
  label,
  format: "[$€]#,##0",
  value,
  comparison,
});

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function draw(
  entries: ReturnType<typeof entry>[],
  filters: {
    period: string;
    compare: string;
    soFar?: boolean;
    steppedBack?: string;
    whole?: { start: string; end: string };
  } = { period: "year_to_date", compare: "prior_year" },
) {
  vi.stubGlobal("Anfra", {
    block: { data: entries, filters, inputs: {} },
  });
  runInThisContext(`(() => {\n${script}\n})();`);
}

const gross = () => [
  entry("Gross", 200, 180),
  entry("Markdowns", 20, 18),
  entry("Discount codes", 10, 8),
  entry("Before refunds", 170, 154),
  entry("Refunds", 10, 8),
  entry("Net", 160, 146),
];
const moved = (before = 140) => [
  entry("Net", 160, before),
  entry("Orders", 40, 36),
  entry("Before refunds", 170, before + 10),
  entry("Refunds", 10, 10),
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
  draw(moved(158));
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
  expect(rows()[0]).toMatchObject({ name: "Previous period", number: "€140" });
  expect(rows()[4]).toMatchObject({ name: "This period", number: "€160" });
});

it("calls the year before no this year, on the first day of a year to date", () => {
  draw(moved(), {
    period: "year_to_date",
    compare: "prior_year",
    steppedBack: "2027 has no complete day yet, so this is 2026.",
  });
  expect(rows()[4]?.name).toBe("This period");
});

it("asks for a comparison when none is chosen", () => {
  draw(moved().map((each) => ({ ...each, comparison: null })));
  expect(rows()).toHaveLength(0);
  expect(document.querySelector("p")?.textContent).toMatch(/comparison/u);
});

it("says there is no complete day yet, not that a comparison is missing", () => {
  const nothing = moved().map((each) => ({ ...each, comparison: null }));
  draw(nothing, { period: "today", compare: "prior_year", soFar: true });
  expect(document.querySelector("p")?.textContent).toBe(
    "No complete day to compare yet.",
  );
  document.body.replaceChildren();
  draw(nothing, { period: "today", compare: "none", soFar: true });
  expect(document.querySelector("p")?.textContent).toMatch(/^Choose/u);
});

it("sets complete days against the comparison, and names the last of them", () => {
  const whole = [150, 38, 160, 10];
  draw(
    moved().map((each, at) => ({ ...each, whole: whole[at] })),
    {
      period: "month_to_date",
      compare: "prior_year",
      whole: { start: "2026-12-01", end: "2026-12-22" },
    },
  );
  expect(rows()[4]?.number).toBe("€150");
  expect(rows()[4]?.name).toMatch(/^This period to .*22/u);
});

// The install command leaves a copy that was edited alone, so nothing else
// says that a change reached the example but not the template.
it("is the same script in the template and in the example shop", () => {
  const example = readFileSync(
    fileURLToPath(import.meta.url).replace(
      /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
      "examples/ecommerce/blocks/net_sales_walk.js",
    ),
    "utf8",
  );
  expect(example).toBe(script);
});

// A trend by month compares with a year earlier whatever the page's comparison
// is, so a walk over one stood under the wrong name. Tiles follow the page.
it("is drawn from the page's tiles, whose comparison is the page's own", () => {
  for (const page of ["overview", "profit"]) {
    const file = readFileSync(
      fileURLToPath(import.meta.url).replace(
        /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
        `templates/ecommerce/pages/management/${page}.yml`,
      ),
      "utf8",
    );
    const blocks = file.split(/^ {6}- /mu);
    const walks = blocks.filter((each) =>
      each.includes("draw: net_sales_walk"),
    );
    expect(walks, page).toHaveLength(1);
    expect(walks[0], page).toMatch(/^kpi_tiles:/u);
  }
});
