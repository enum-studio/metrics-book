// Each logo is drawn in its owner's colours: a one-colour file in its brand
// colour where that stands off the page, the ink where it would vanish.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BRAND,
  LOGOS,
  MIN_CONTRAST,
  SURFACE,
  contrast,
  logoColour,
} from "./logos";

const DIR = join(import.meta.dirname, "../assets/logos");
const svgs = readdirSync(DIR)
  .filter((file) => file.endsWith(".svg"))
  .map((file) => file.slice(0, -".svg".length));
/** A one-colour file draws everything in the ink: fill="currentColor" on its root. */
const oneColour = (file: string) =>
  /^<svg [^>]*fill="currentColor"/.test(
    readFileSync(join(DIR, `${file}.svg`), "utf8"),
  );
const tokens = readFileSync(
  join(import.meta.dirname, "../../../../packages/tokens/tokens.css"),
  "utf8",
);

describe("logo colours", () => {
  it.each(svgs)(
    "%s has a brand colour exactly when it is drawn in one colour",
    (file) => {
      expect(BRAND[file] !== undefined, file).toBe(oneColour(file));
    },
  );

  it("names only files that exist, as #rrggbb", () => {
    for (const [file, hex] of Object.entries(BRAND)) {
      expect(svgs, file).toContain(file);
      expect(hex, file).toMatch(/^#[0-9A-F]{6}$/);
    }
  });

  it("measures against the pages' own surfaces", () => {
    const surfaces = [
      ...tokens.matchAll(/^\s*--surface:\s*(#[0-9a-f]{6});/gim),
    ].map((m) => m[1].toLowerCase());
    expect(surfaces[0]).toBe(SURFACE.light);
    expect(surfaces.slice(1)).toEqual([SURFACE.dark, SURFACE.dark]);
  });

  it("shows a brand colour in both themes when it stands off both pages", () => {
    expect(logoColour("dbt Core")).toBe("light-dark(#FF694A, #FF694A)");
    expect(logoColour("dlt")).toBe("light-dark(#59C1D5, #59C1D5)");
  });

  it("takes the ink where a brand colour would vanish", () => {
    // Yellow on white, and black or near black on the dark page.
    expect(logoColour("ClickHouse")).toBe("light-dark(currentColor, #FFCC01)");
    expect(logoColour("GitHub")).toBe("light-dark(#181717, currentColor)");
    // Postgres blue stands 3.5 off the dark page, which reads as a shadow.
    expect(logoColour("Postgres")).toBe("light-dark(#4169E1, currentColor)");
    expect(logoColour("Zendesk")).toBe("light-dark(#03363D, currentColor)");
    for (const [file, hex] of Object.entries(BRAND))
      for (const theme of ["light", "dark"] as const)
        if (
          hex !== undefined &&
          contrast(hex, SURFACE[theme]) < MIN_CONTRAST[theme]
        )
          expect(
            Object.entries(LOGOS)
              .filter(([, f]) => f === file)
              .every(
                ([name]) => logoColour(name)?.includes("currentColor") ?? true,
              ),
            `${file} in ${theme}`,
          ).toBe(true);
  });

  it("leaves files with their own colours, and names without a logo, alone", () => {
    expect(logoColour("anfra")).toBeUndefined();
    expect(logoColour("DuckDB")).toBeUndefined();
    expect(logoColour("Codex")).toBeUndefined();
  });

  it("measures contrast as WCAG does", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });
});
