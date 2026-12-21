import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

// The ecommerce template's walk between sales figures is the project's own
// block. These prove its shape, not any figure: a row for each step, totals in
// the current colour, and the comparison needed for what moved sales.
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

let width = 0;
const sizes = ["clientWidth", "clientHeight"] as const;
const original = sizes.map(
  (name) =>
    [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const,
);
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of original) {
    if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
    else Reflect.deleteProperty(Element.prototype, name);
  }
});

function draw(entries: ReturnType<typeof entry>[]) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
    },
  );
  vi.stubGlobal("Anfra", {
    block: { data: entries, filters: {}, inputs: { grain: "month" } },
  });
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get: () => 300,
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
const rows = () => [...document.querySelectorAll("svg g")];

it.each([240, 375, 768, 1920])(
  "draws a row for each step from gross to net at %i wide",
  (shown) => {
    width = shown;
    draw(gross());
    expect(rows()).toHaveLength(6);
    const fills = rows().map((row) =>
      row.querySelector("rect")?.getAttribute("fill"),
    );
    expect(fills[0]).toBe("var(--mb-current)");
    expect(fills[3]).toBe("var(--mb-current)");
    expect(fills[5]).toBe("var(--mb-current)");
    expect(fills[1]).not.toBe("var(--mb-current)");
    expect(document.querySelector("svg")?.getAttribute("viewBox")).toBe(
      `0 0 ${String(Math.max(240, shown))} 300`,
    );
  },
);

it("draws what moved net sales as gains and losses between two figures", () => {
  width = 375;
  draw(moved());
  expect(rows()).toHaveLength(5);
  const fills = rows().map((row) =>
    row.querySelector("rect")?.getAttribute("fill"),
  );
  // The two totals are figures; the three moves are bars.
  expect(fills[0]).toBeUndefined();
  expect(fills[4]).toBeUndefined();
  for (const fill of fills.slice(1, 4))
    expect(fill).toMatch(/--mb-(better|worse)/u);
  // No sentence over or under the drawing: the first and last rows say it.
  expect(document.querySelector("figcaption")).toBeNull();
});

it("asks for a comparison when none is chosen", () => {
  width = 375;
  draw(
    moved().map((each) => ({ ...each, previous: [] as typeof each.previous })),
  );
  expect(rows()).toHaveLength(0);
  expect(document.querySelector("svg text")?.textContent).toMatch(
    /comparison/u,
  );
});
