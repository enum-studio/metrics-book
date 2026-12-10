import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "tiles.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//gu, "");

// The text of every rule that carries this selector.
const rule = (selector: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter((match) => match[1]?.trim() === selector)
    .map((match) => match[2])
    .join("\n");

it("keeps a status change figure whole and lets its words wrap", () => {
  expect(rule("[data-kpi-status-change] > [data-status-figure]")).toContain(
    "white-space: nowrap",
  );
  const words = rule(
    "[data-kpi-status-change] > span:not([data-status-figure])",
  );
  expect(words).not.toContain("nowrap");
  expect(words).toContain("white-space: normal");
  expect(words).toContain("overflow-wrap: anywhere");
  expect(rule("[data-kpi-status-change]")).toContain("white-space: normal");
});
