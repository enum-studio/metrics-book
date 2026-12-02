import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { PALETTES, paletteStyle, readMode } from "./palettes";

const FOLDER = new URL(
  "../../../cli/src/metrics_book/assets/palettes/",
  import.meta.url,
);

function fromCli(name: string, mode: "light" | "dark"): Record<string, string> {
  const text = readFileSync(new URL(`${name}.yml`, FOLDER), "utf8");
  const parent = /^extends:\s*(\S+)/m.exec(text)?.[1];
  return { ...(parent ? fromCli(parent, mode) : {}), ...readMode(text, mode) };
}

describe("palettes", () => {
  it("shows every core palette the CLI ships, with its own colours", () => {
    const shipped = readdirSync(FOLDER)
      .filter((f) => f.endsWith(".yml"))
      .map((f) => f.replace(/\.yml$/, ""));
    expect(PALETTES.map((p) => p.name).sort()).toEqual(shipped.sort());
    for (const palette of PALETTES)
      for (const mode of ["light", "dark"] as const) {
        const cli = fromCli(palette.name, mode);
        expect(palette[mode], `${palette.name} ${mode}`).toEqual({
          accent: cli.accent,
          soft: cli["accent-soft"],
        });
      }
  });

  it("paints a preview in both modes", () => {
    expect(paletteStyle(PALETTES[0])).toBe(
      "--a: light-dark(#1f4a3a, #8fc1a6); --s: light-dark(#e5efe9, #21332b)",
    );
  });
});
