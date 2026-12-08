import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { KitSpecimen, stateRules } from "./kit-specimen";

const brand = parseBrand({
  ...DEFAULT_LOOK,
  name: "Acme",
  paths: {},
  locale: "en-GB",
  currency: "EUR",
});

function drawn(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => {
    createRoot(host).render(<KitSpecimen brand={brand} />);
  });
  return host;
}

it("draws every component the kit lists, with its states, and no data", () => {
  // Each component's class line in the kit's manifest, such as
  // `class: mb-button, mb-button primary, mb-button destructive`.
  const manifest = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../packages/kit/components.yml",
    ),
    "utf8",
  );
  const classes = [...manifest.matchAll(/^ {4}class: (.+)$/gm)].flatMap(
    (match) => (match[1] ?? "").split(/,\s*/),
  );
  expect(classes.length).toBeGreaterThanOrEqual(12);
  const host = drawn();
  for (const each of classes)
    expect(
      host.querySelector(`.${each.trim().split(" ").join(".")}`),
      each,
    ).not.toBeNull();
  for (const state of ["hover", "pressed", "focus"])
    expect(
      host.querySelector(`.mb-button[data-specimen-state="${state}"]`),
    ).not.toBeNull();
  expect(host.querySelector(".mb-button:disabled")).not.toBeNull();
  expect(
    host.querySelector('.mb-segmented [aria-pressed="true"]'),
  ).not.toBeNull();
  // One primary action per group of actions, and no link or form anywhere.
  const rows = host.querySelectorAll(
    '[data-specimen="button-states"] [role="group"]',
  );
  expect(rows).toHaveLength(5);
  for (const row of Array.from(rows))
    expect(row.querySelectorAll(".mb-button.primary")).toHaveLength(1);
  for (const group of Array.from(host.querySelectorAll('[role="group"]')))
    expect(
      group.querySelectorAll(".mb-button.primary").length,
    ).toBeLessThanOrEqual(1);
  expect(host.querySelectorAll("a, form, iframe, img")).toHaveLength(0);
  expect(host.querySelector('[data-mb-chart] svg[role="img"]')).not.toBeNull();
});

it("draws each state from the kit's own rule, written as an attribute", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    ".mb-button:not(:disabled):hover { color: red }" +
      ".mb-button:active { color: blue }" +
      "@media (hover: hover) { .mb-table tr:hover { color: green } }" +
      ".mb-button:focus-visible { outline: 2px solid }" +
      ".mb-card { color: black }",
  );
  const rules = stateRules([sheet]).join("\n");
  expect(rules).toContain(
    '.mb-button:not(:disabled)[data-specimen-state~="hover"]',
  );
  expect(rules).toContain('.mb-button[data-specimen-state~="pressed"]');
  expect(rules).toContain('.mb-button[data-specimen-state~="focus"]');
  expect(rules).toMatch(
    /@media \(hover: hover\) \{ \.mb-table tr\[data-specimen-state~="hover"\]/,
  );
  expect(rules).not.toContain(".mb-card");
});

it("leaves an escaped colon inside a class name alone", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    ".\\[\\&\\:hover\\]\\:underline:hover { color: red }" +
      ".hover\\:bg:hover { color: blue }",
  );
  const rules = stateRules([sheet]);
  expect(rules).toHaveLength(2);
  for (const rule of rules) {
    expect(rule).toContain('[data-specimen-state~="hover"]');
    expect(rule).not.toMatch(/\\\[data-specimen/);
    expect(() => {
      new CSSStyleSheet().insertRule(rule);
    }).not.toThrow();
  }
});

it("shows the change in both styles and names each trend line at its end", () => {
  const host = drawn();
  const pills = host.querySelectorAll(".mb-change.pill");
  const rows = [...host.querySelectorAll("h3")]
    .find((heading) => heading.textContent === "Change")
    ?.parentElement?.querySelectorAll(":scope > div > div");
  expect(rows).toHaveLength(2);
  const labels = [...(rows ?? [])].map(
    (row) => row.querySelector(".mb-type-meta")?.textContent,
  );
  // The default look draws the tiles' change as a pill.
  expect(labels).toEqual(["Pill, this look", "Inline"]);
  for (const row of rows ?? [])
    expect(
      [...row.querySelectorAll(".mb-change")].map(
        (change) => change.getAttribute("data-outcome") ?? "unchanged",
      ),
    ).toEqual(["better", "worse", "unchanged"]);
  expect(pills.length).toBeGreaterThanOrEqual(3);
  const figure = host.querySelector(".mb-trend");
  expect(
    [...(figure?.querySelectorAll(":scope > span") ?? [])].map(
      (label) => label.textContent,
    ),
  ).toEqual(["This year", "Plan", "Last year"]);
});
