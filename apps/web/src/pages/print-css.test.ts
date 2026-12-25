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

it("leaves every control and every row of controls out of a block's picture, but not its content", () => {
  const start = "[data-picture]\n  :is(";
  expect(css.split(start)).toHaveLength(2);
  expect(rule(start)).toContain("display: none");
  const from = css.indexOf(start);
  const selectors = css.slice(from, css.indexOf(") {", from));
  for (const each of [
    "select",
    "input",
    "textarea",
    ".mb-segmented",
    '[role="tablist"]',
    "a[download]",
    "[data-tools]",
    "[data-table-toolbar]",
    "[data-screen-only]",
  ])
    expect(selectors).toContain(each);
  // A tile's number, a metric's name and a heading are what the picture shows.
  expect(selectors).toContain(
    "button:not(.explained-name, .rows-number, .data-heading > button)",
  );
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
  expect(
    rule("[data-pdf] .block-titled > :is([data-block-title], .title-hinted)"),
  ).toContain("break-after: avoid");
  expect(exact("[data-pdf] .report-section-blocks")).toContain(
    "break-before: avoid",
  );
  // Only a table splits, between rows; a chart, map or grid moves whole.
  expect(rule("> :not(:has(.print-table, [data-column-part]))")).toContain(
    "break-inside: avoid",
  );
  // One too wide for the paper splits between its parts.
  expect(exact("[data-column-part]")).toContain("break-inside: avoid");
  expect(exact(".print-table thead")).toContain("break-after: avoid");
});
