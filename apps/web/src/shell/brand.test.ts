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
  components: {
    rail: { style: "dark" },
    page: { inset: "none" },
    kpi_tiles: { layout: "cards" },
    segmented: { style: "pills" },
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
    rail: "dark",
    pageInset: "none",
    kpiLayout: "cards",
    segmented: "pills",
    sectionNumbers: "true",
  });
  expect(document.documentElement.hasAttribute("style")).toBe(false);
  chooseTheme("light");
  applyBrand(parseBrand(brand));
  expect(shownTheme()).toBe("light");
  chooseTheme("system");
  expect(shownTheme()).toBe("light");
});

it("fixes a one-mode project even when the saved choice asks for the other", () => {
  applyBrand(parseBrand({ ...brand, modes: ["dark"] }));
  chooseTheme("light");
  expect(shownTheme()).toBe("dark");
});
