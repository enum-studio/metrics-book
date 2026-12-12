import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import {
  KitSpecimen,
  KitSpecimenPage,
  insertStateRules,
  stateRules,
} from "./kit-specimen";

const brand = parseBrand({
  ...DEFAULT_LOOK,
  name: "Acme",
  paths: {},
  locale: "en-GB",
  currency: "EUR",
});

function drawn(rejected = 0, look = brand): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => {
    createRoot(host).render(<KitSpecimen brand={look} rejected={rejected} />);
  });
  return host;
}

const kitCss = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../packages/kit/kit.css",
  ),
  "utf8",
);

it("draws every class kit.css draws", () => {
  const classes = new Set(
    [...kitCss.matchAll(/\.(mb-[a-z0-9-]+)/g)].map((match) => match[1]),
  );
  expect(classes.size).toBeGreaterThanOrEqual(20);
  const host = drawn();
  for (const each of classes)
    expect(host.querySelector(`.${String(each)}`), each).not.toBeNull();
});

it("draws the block states, a menu and the tooltip in both styles", () => {
  const host = drawn();
  expect(host.querySelector(".mb-empty .mb-button")).not.toBeNull();
  expect(host.querySelector(".mb-error code")).not.toBeNull();
  expect(host.querySelectorAll(".mb-loading").length).toBeGreaterThan(0);
  expect(
    host.querySelectorAll('.mb-menu[role="menu"] [role="menuitem"]').length,
  ).toBeGreaterThan(1);
  const styles = (look: Element) =>
    [...look.querySelectorAll(".mb-tooltip")].map((tip) => [
      tip.getAttribute("data-specimen-tooltip"),
      (tip as HTMLElement).style.getPropertyValue("--mb-tooltip-ground"),
      tip.parentElement?.querySelector(".mb-type-meta")?.textContent,
    ]);
  expect(styles(host)).toEqual([
    ["raised", "var(--mb-surface-raised)", "Raised, this look"],
    ["inverse", "var(--mb-ink)", "Inverse"],
  ]);
  const inverse = parseBrand({
    ...DEFAULT_LOOK,
    name: "Acme",
    paths: {},
    locale: "en-GB",
    currency: "EUR",
    components: {
      ...DEFAULT_LOOK.components,
      tooltip: { style: "inverse" },
    },
  });
  expect(styles(drawn(0, inverse)).map((row) => row[2])).toEqual([
    "Raised",
    "Inverse, this look",
  ]);
  // The segmented control's every state beside its selected one.
  const segmented = host.querySelector(".mb-segmented");
  for (const state of ["hover", "pressed", "focus"])
    expect(
      segmented?.querySelector(`[data-specimen-state="${state}"]`),
      state,
    ).not.toBeNull();
  expect(segmented?.querySelector("button:disabled")).not.toBeNull();
  expect(segmented?.querySelectorAll("button")).toHaveLength(5);
});

it("counts the state rules the browser refuses and shows the count", () => {
  const sheet = new CSSStyleSheet();
  expect(
    insertStateRules(sheet, [
      '.mb-button[data-specimen-state~="hover"] { color: var(--mb-worse) }',
      ".mb-button[ { color: var(--mb-accent) }",
      "@@ nonsense",
    ]),
  ).toBe(2);
  expect(sheet.cssRules).toHaveLength(1);
  expect(drawn().querySelector('[data-specimen="rejected"]')).toBeNull();
  expect(
    drawn(2).querySelector('[data-specimen="rejected"]')?.textContent,
  ).toBe("2 state rules of the kit could not be drawn.");
});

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
    ".mb-button:not(:disabled):hover { color: var(--mb-worse) }" +
      ".mb-button:active { color: var(--mb-accent) }" +
      "@media (hover: hover) { .mb-table tr:hover { color: var(--mb-better) } }" +
      ".mb-button:focus-visible { outline: 2px solid }" +
      ".mb-card { color: var(--mb-ink) }",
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
    ".\\[\\&\\:hover\\]\\:underline:hover { color: var(--mb-worse) }" +
      ".hover\\:bg:hover { color: var(--mb-accent) }",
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

it("settles as failed when a rewritten state rule is refused", () => {
  // jsdom has no adopted sheets or font set; the browser's are an array and
  // a set whose fonts are ready.
  Object.defineProperty(document, "adoptedStyleSheets", {
    value: [],
    writable: true,
    configurable: true,
  });
  Object.defineProperty(document, "fonts", {
    value: { ready: Promise.resolve() },
    configurable: true,
  });
  const style = document.createElement("style");
  style.textContent = ".mb-button:hover { color: var(--mb-worse) }";
  document.head.append(style);
  const refuse = vi
    .spyOn(CSSStyleSheet.prototype, "insertRule")
    .mockImplementation(() => {
      throw new DOMException("refused", "SyntaxError");
    });
  const client = new QueryClient();
  client.setQueryData(brandQuery.queryKey, brand);
  const host = document.createElement("div");
  document.body.append(host);
  try {
    act(() => {
      createRoot(host).render(
        <QueryClientProvider client={client}>
          <KitSpecimenPage />
        </QueryClientProvider>,
      );
    });
    expect(document.body.getAttribute("data-page-settled")).toBe("failed");
    expect(
      host.querySelector('[data-specimen="rejected"]')?.textContent,
    ).toMatch(/^[1-9][0-9]* state rules? of the kit could not be drawn\.$/);
  } finally {
    refuse.mockRestore();
    style.remove();
    Reflect.deleteProperty(document, "adoptedStyleSheets");
    Reflect.deleteProperty(document, "fonts");
    document.body.removeAttribute("data-page-settled");
  }
});
