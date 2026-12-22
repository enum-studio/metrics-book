import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

// The ecommerce template's step chart is the project's own block, drawn in
// the page's frame; the core cannot thin its dates, so this proves the
// template's drawing does at every width the kit checks.
const script = readFileSync(
  fileURLToPath(import.meta.url).replace(
    /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
    "templates/ecommerce/blocks/step_chart.js",
  ),
  "utf8",
);

const months = (start: string, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const date = new Date(start);
    date.setUTCMonth(date.getUTCMonth() + index);
    return { date: date.toISOString().slice(0, 10), value: 1000 + index * 37 };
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
  // The block's sizes are stubbed on the prototype; put each back.
  for (const [name, descriptor] of original) {
    if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
    else Reflect.deleteProperty(Element.prototype, name);
  }
});

function draw(current: number, previous: number, keep?: number[]) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
    },
  );
  vi.stubGlobal("Anfra", {
    block: {
      data: [
        {
          label: "Net sales",
          format: "#,##0",
          current: months("2026-01-01", current),
          previous: months("2025-01-01", previous).filter(
            (_, index) => !keep || keep.includes(index),
          ),
        },
      ],
      filters: {
        period: "year_to_date",
        compare: "prior_year",
        range: { start: "2026-01-01" },
        comparison: { start: "2025-01-01" },
      },
      inputs: { grain: "month" },
    },
  });
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  // The plot takes what the key leaves: 16 px less once it names a line.
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get: () => (document.querySelector("figcaption")?.textContent ? 272 : 288),
  });
  // The block runs as a script in its frame: run it in this page, in a
  // scope of its own so each run can declare its names again.
  runInThisContext(`(() => {\n${script}\n})();`);
  // The x-axis dates: the axis labels drawn without a vertical nudge.
  return [...document.querySelectorAll("g.mb-chart-axis > text")]
    .filter((text) => !text.hasAttribute("dy"))
    .map((text) => {
      const x = Number(text.getAttribute("x"));
      // About 6.6 px a character at 12 px, wider than the real glyphs.
      const size = text.textContent.length * 6.6;
      return text.getAttribute("text-anchor") === "end"
        ? { from: x - size, to: x }
        : { from: x - size / 2, to: x + size / 2 };
    });
}

it.each([
  [12, 12],
  [9, 12],
  [2, 12],
  [3, 12],
  [24, 24],
])(
  "keeps the step chart's dates apart at every width (%i months, %i compared)",
  (current, previous) => {
    for (const shown of [240, 375, 768, 1024, 1280, 1920]) {
      width = shown;
      const labels = draw(current, previous);
      // The last date always shows; a run of months shows its first too.
      expect(labels.length).toBeGreaterThanOrEqual(current >= 9 ? 2 : 1);
      labels.slice(1).forEach((label, index) => {
        expect(label.from - (labels[index]?.to ?? 0)).toBeGreaterThan(4);
      });
      document.body.replaceChildren();
    }
  },
);

const lines = () =>
  [...document.querySelectorAll("figcaption span")].map(
    (each) => each.textContent,
  );

it("sizes the drawing to the plot the key leaves, so it never scales", () => {
  width = 375;
  draw(12, 12);
  expect(document.querySelector("svg")?.getAttribute("viewBox")).toBe(
    "0 0 375 272",
  );
});

it("names its two lines and says nothing more around the drawing", () => {
  width = 375;
  draw(12, 12);
  expect(lines()).toEqual(["This year", "Last year"]);
  expect(document.querySelectorAll("p")).toHaveLength(0);
});

it("marks and labels the last step alone; the rest answer on hover", () => {
  width = 768;
  draw(12, 12);
  expect(document.querySelectorAll("svg circle")).toHaveLength(1);
  expect(document.querySelectorAll("svg .mb-chart-value")).toHaveLength(1);
  expect(document.querySelectorAll("svg rect > title")).toHaveLength(24);
});

it("keeps the comparison visible when the selected period has no rows", () => {
  width = 375;
  expect(draw(0, 12).length).toBeGreaterThan(1);
  expect(document.querySelector("svg desc")?.textContent).toMatch(/no value/u);
  expect(document.querySelectorAll("svg rect > title")).toHaveLength(12);
  expect(document.querySelectorAll("svg circle")).toHaveLength(0);
});

it("keeps sparse comparison dates apart and inside the plot", () => {
  width = 375;
  const labels = draw(0, 12, [0, 1, 11]);
  expect(labels).toHaveLength(2);
  expect(labels[0]?.to).toBeLessThan(labels[1]?.from ?? 0);
  document.body.replaceChildren();
  const december = draw(0, 12, [11]);
  expect(december).toHaveLength(1);
  expect(december[0]?.to).toBeLessThanOrEqual(width);
});
