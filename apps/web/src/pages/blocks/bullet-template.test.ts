import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

// The ecommerce template's bullet drawing is the project's own block, drawn in
// the page's frame. These prove its shape, not any figure: a bar for each
// month with a value, a plan tick for each month with a plan, and the bar in
// the better or worse colour by the variance.
const script = readFileSync(
  fileURLToPath(import.meta.url).replace(
    /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
    "templates/ecommerce/blocks/bullet.js",
  ),
  "utf8",
);

const month = (index: number) =>
  `2026-${String(index + 1).padStart(2, "0")}-01`;
const series = (values: (number | null)[]) =>
  values.map((value, index) => ({
    date: month(index),
    value: value ?? Number.NaN,
  }));
const entry = (label: string, values: (number | null)[], format = "#,##0") => ({
  label,
  format,
  current: series(values),
  previous: [],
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
    get: () => 288,
  });
  runInThisContext(`(() => {\n${script}\n})();`);
}

const bars = () => [...document.querySelectorAll("svg rect[rx='2']")];

it.each([240, 375, 768, 1920])(
  "draws a bar and a plan tick for each month at %i wide",
  (shown) => {
    width = shown;
    draw([
      entry("Net sales", [10, 12, 9, 14, null]),
      entry("Plan", [11, 11, 11, 11, 11]),
      entry("Variance", [-0.1, 0.1, -0.2, 0.2, null], "0.0%"),
    ]);
    // Four months have a value; five have a plan; the key adds two swatches.
    expect(bars()).toHaveLength(4 + 2);
    expect(
      document.querySelectorAll("svg line[stroke-width='2.5']"),
    ).toHaveLength(5 + 1);
    expect(document.querySelector("svg")?.getAttribute("viewBox")).toBe(
      `0 0 ${String(Math.max(240, shown))} 288`,
    );
  },
);

it("colours a bar by the variance and says so on hover", () => {
  width = 375;
  draw([
    entry("Net sales", [10, 12]),
    entry("Plan", [11, 11]),
    entry("Variance", [-0.1, 0.1], "0.0%"),
  ]);
  const fills = bars()
    .slice(0, 2)
    .map((bar) => bar.getAttribute("fill"));
  expect(fills[0]).toMatch(/--mb-worse/u);
  expect(fills[1]).toMatch(/--mb-better/u);
  const titles = [...document.querySelectorAll("svg g > title")].map(
    (title) => title.textContent,
  );
  expect(titles[0]).toMatch(/behind/u);
  expect(titles[1]).toMatch(/ahead/u);
});

it("offers a choice when the page lists more than one set", () => {
  width = 375;
  draw([
    entry("Net sales", [10]),
    entry("Plan", [11]),
    entry("Variance", [-0.1], "0.0%"),
    entry("Orders", [5]),
    entry("Orders plan", [4]),
    entry("Orders variance", [0.2], "0.0%"),
  ]);
  const options = [...document.querySelectorAll("select option")].map(
    (option) => option.textContent,
  );
  expect(options).toEqual(["Net sales", "Orders"]);
});

it("says so when the period holds no value", () => {
  width = 375;
  draw([entry("Net sales", []), entry("Plan", []), entry("Variance", [])]);
  expect(document.querySelector("svg text")?.textContent).toMatch(/No values/u);
  expect(document.querySelector("figcaption")).toBeNull();
});
