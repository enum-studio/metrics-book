import { expect, it, vi } from "vitest";
import { applyBrand, parseBrand } from "./brand";
import { chooseTheme, shownTheme, startTheme } from "./theme";

const brand = {
  name: "Acme",
  paths: {},
  locale: "en-GB",
  currency: "EUR",
  modes: ["light", "dark"],
  default_mode: "dark",
  week_starts: "sunday",
  density: "compact",
  material: "glass",
  components: {
    rail: { style: "dark" },
    page: { inset: "none" },
    kpi_tiles: { layout: "cards" },
    segmented: { style: "pills" },
    nav_item: { style: "filled" },
    tooltip: { style: "inverse" },
    section_titles: { numbered: true },
  },
};

it("applies the look as attributes and defaults before a person chooses", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
  }));
  startTheme();
  applyBrand(parseBrand(brand));
  expect(shownTheme()).toBe("dark");
  expect(document.documentElement.dataset).toMatchObject({
    corners: "round",
    density: "compact",
    material: "glass",
    rail: "dark",
    pageInset: "none",
    kpiLayout: "cards",
    segmented: "pills",
    navItem: "filled",
    tooltip: "inverse",
    sectionNumbers: "true",
  });
  expect(document.documentElement.hasAttribute("style")).toBe(false);
  chooseTheme("light");
  applyBrand(parseBrand(brand));
  expect(shownTheme()).toBe("light");
  chooseTheme("system");
  expect(shownTheme()).toBe("light");
});

it("draws a brand.json from before the rail item and tooltip settings as it did", () => {
  const older = Object.fromEntries(
    Object.entries(brand.components).filter(
      ([group]) => group !== "nav_item" && group !== "tooltip",
    ),
  );
  applyBrand(parseBrand({ ...brand, components: older }));
  expect(document.documentElement.dataset).toMatchObject({
    navItem: "soft",
    tooltip: "raised",
  });
});

it("refuses a rail item or tooltip style it does not know", () => {
  for (const [group, style] of [
    ["nav_item", "solid"],
    ["tooltip", "dark"],
  ] as const) {
    expect(() =>
      parseBrand({
        ...brand,
        components: { ...brand.components, [group]: { style } },
      }),
    ).toThrow(`brand.json has invalid ${group}`);
  }
});

it("fixes a one-mode project even when the saved choice asks for the other", () => {
  applyBrand(parseBrand({ ...brand, modes: ["dark"] }));
  chooseTheme("light");
  expect(shownTheme()).toBe("dark");
});
