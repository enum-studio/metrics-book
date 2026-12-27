import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

// The ecommerce template's bullet drawing is the project's own block, drawn in
// the page's frame. These prove its shape, not any figure: a bar for each
// month with a value, a plan tick for each month with a plan, one colour that is
// full on or above plan and light below it, and one number beside the last bar.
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
    // Four months have a value and five have a plan.
    expect(bars()).toHaveLength(4);
    expect(
      document.querySelectorAll("svg line[stroke-width='2.5']"),
    ).toHaveLength(5);
    expect(document.querySelector("svg")?.getAttribute("viewBox")).toBe(
      `0 0 ${String(Math.max(240, shown))} 288`,
    );
  },
);

it("draws one hue, light below plan, and says so on hover", () => {
  width = 375;
  draw([
    entry("Net sales", [10, 12]),
    entry("Plan", [11, 11]),
    entry("Variance", [-0.1, 0.1], "0.0%"),
  ]);
  const fills = bars().map((bar) => bar.getAttribute("fill"));
  expect(fills[0]).toMatch(/^color-mix\(.*--mb-current.*--mb-surface/u);
  expect(fills[1]).toBe("var(--mb-current)");
  const titles = [...document.querySelectorAll("svg g > title")].map(
    (title) => title.textContent,
  );
  expect(titles[0]).toMatch(/below it$/u);
  expect(titles[1]).toMatch(/above it$/u);
});

it.each([240, 375, 768, 1920])(
  "puts the last bar's number beside it, clear of every plan tick, at %i wide",
  (shown) => {
    width = shown;
    // The last month's plan sits right where the number would stand.
    draw([
      entry("Net sales", [10, 12, 9.8]),
      entry("Plan", [11, 11, 10]),
      entry("Variance", [-0.1, 0.1, -0.02], "0.0%"),
    ]);
    const labels = [...document.querySelectorAll("svg .mb-chart-value")];
    expect(labels).toHaveLength(1);
    const [label] = labels;
    const last = bars().at(-1);
    const number = (element: Element | undefined, name: string) =>
      Number(element?.getAttribute(name));
    const edge = number(last, "x") + number(last, "width");
    expect(number(label, "x")).toBeGreaterThan(edge);
    expect(number(label, "x") - edge).toBeLessThan(12);
    expect(number(label, "y")).toBeGreaterThanOrEqual(number(last, "y"));
    for (const tick of document.querySelectorAll("line[stroke-width='2.5']"))
      expect(
        Math.abs(number(tick, "y1") - number(label, "y")),
      ).toBeGreaterThanOrEqual(10);
  },
);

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
  const choices = [
    ...document.querySelectorAll<HTMLButtonElement>(".mb-segmented button"),
  ];
  expect(choices.map((each) => each.textContent)).toEqual([
    "Net sales",
    "Orders",
  ]);
  expect(bars()[0]?.getAttribute("fill")).toMatch(/^color-mix/u);
  choices[1]?.click();
  expect(choices.map((each) => each.getAttribute("aria-pressed"))).toEqual([
    "false",
    "true",
  ]);
  expect(bars()[0]?.getAttribute("fill")).toBe("var(--mb-current)");
});

it("says so when the period holds no value", () => {
  width = 375;
  draw([entry("Net sales", []), entry("Plan", []), entry("Variance", [])]);
  expect(document.querySelector("svg text")?.textContent).toMatch(/No values/u);
});

it("says to which day the last month runs while it holds only some of its days", () => {
  width = 375;
  const over = (end: string) => {
    document.body.replaceChildren();
    draw(
      [
        entry("Net sales", [10, 12]),
        entry("Plan", [11, 11]),
        entry("Variance", [-0.1, 0.1], "0.0%"),
      ].map((each) => ({ ...each, range: { start: "2026-01-01", end } })),
    );
    return [...document.querySelectorAll("svg g > title")].map(
      (title) => title.textContent,
    );
  };
  const [january, february] = over("2026-02-26");
  expect(january).not.toContain(" to ");
  expect(february).toMatch(/2026 to (?:26 Feb|Feb 26): /u);
  // A month held whole is named alone.
  expect(over("2026-02-28")[1]).not.toContain(" to ");
});
