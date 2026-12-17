import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "print.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//gu, "");

// The body of the rule whose selector holds this text.
const rule = (selector: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter((match) => match[1]?.includes(selector))
    .map((match) => match[2])
    .join("\n");

// The body of the rule whose whole selector is this.
const exact = (selector: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter((match) => match[1]?.trim() === selector)
    .map((match) => match[2])
    .join("\n");

it("prints no control of any block: tabs, pickers, buttons, downloads", () => {
  const start = "[data-print]\n    :is(";
  expect(rule(start)).toContain("display: none");
  expect(css.split(start)).toHaveLength(2);
  const from = css.indexOf(start);
  const selectors = css.slice(from, css.indexOf(") {", from));
  // The elements the map, trend, pivot, chart and table blocks draw for a reader to press.
  for (const each of [
    "button",
    "select",
    "input",
    ".mb-button",
    ".mb-segmented",
    '[role="tablist"]',
    "a[download]",
    ".select-control",
  ])
    expect(selectors).toContain(each);
});

it("uses the sheet surface for the paper background of every PDF", () => {
  for (const element of ["html", "body"]) {
    expect(rule(`${element}:has([data-pdf])`)).toContain(
      "background: var(--mb-surface)",
    );
  }
});

it("keeps a heading with the block under it, and a block that cannot split whole", () => {
  expect(exact("[data-pdf] [data-screen-only]")).toContain("display: none");
  expect(rule("[data-pdf] :is(.mb-section-title, .section-hinted)")).toContain(
    "break-after: avoid",
  );
  expect(exact("[data-pdf] .report-section-blocks")).toContain(
    "break-before: avoid",
  );
  // Only a table splits, between rows; a chart, map or grid moves whole.
  expect(
    rule("[data-pdf] .report-section-blocks > :not(:has(.print-table))"),
  ).toContain("break-inside: avoid");
  expect(exact(".print-table thead")).toContain("break-after: avoid");
});
