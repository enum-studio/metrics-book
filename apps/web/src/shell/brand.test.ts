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

it("applies a house style's rail, strip, sections, tiles and charts", () => {
  const house = {
    ...brand,
    components: {
      ...brand.components,
      rail: { style: "dark", active: "pill", items: "large", logo_height: 14 },
      kpi_tiles: { layout: "cards", change: "inline", label: "dotted" },
      section_titles: {
        numbered: true,
        number_font: "display",
        number_style: "italic",
        number_colour: "previous",
      },
      strip: { style: "gradient" },
      charts: { line: "bold", tooltip: "inverse" },
      sign_in: { headline: "One.\nTwo." },
    },
  };
  applyBrand(parseBrand(house));
  expect(document.documentElement.dataset).toMatchObject({
    // A pill fills the current row as the look's filled rail item does.
    navItem: "filled",
    railItems: "large",
    strip: "gradient",
    kpiChangeStyle: "inline",
    kpiLabelStyle: "dotted",
    sectionNumberFont: "display",
    sectionNumberStyle: "italic",
    sectionNumberColour: "previous",
    chartLine: "bold",
    chartTooltip: "inverse",
  });
});

it("reads a brand.json without the house style keys at their defaults", () => {
  applyBrand(parseBrand(brand));
  expect(document.documentElement.dataset).toMatchObject({
    railItems: "regular",
    strip: "none",
    kpiChangeStyle: "pill",
    chartTooltip: "raised",
  });
});

it("refuses a house style key it does not know the value of", () => {
  expect(() =>
    parseBrand({
      ...brand,
      components: { ...brand.components, strip: { style: "rainbow" } },
    }),
  ).toThrow("brand.json has invalid strip");
});

it("fixes a one-mode project even when the saved choice asks for the other", () => {
  applyBrand(parseBrand({ ...brand, modes: ["dark"] }));
  chooseTheme("light");
  expect(shownTheme()).toBe("dark");
});
