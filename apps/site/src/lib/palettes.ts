// The core palettes a project picks from in stack.yml's brand settings, as the
// CLI ships them (apps/cli/src/metrics_book/assets/palettes). The Build page's
// brand tile shows each one's accent and soft accent in both modes. The values
// live in src/data/palettes.json, because the site's image builds without the
// CLI; palettes.test.ts holds the file to the CLI's.
import data from "../data/palettes.json";

export interface Tone {
  accent: string;
  soft: string;
}
export interface Palette {
  name: string;
  light: Tone;
  dark: Tone;
}

export const PALETTES: Palette[] = data;

/** The CSS custom properties that paint a small preview in one palette. */
export function paletteStyle({ light, dark }: Palette): string {
  return `--a: light-dark(${light.accent}, ${dark.accent}); --s: light-dark(${light.soft}, ${dark.soft})`;
}

/** One mode's colours from a palette file's text: the flat keys under `light:` or `dark:`. */
export function readMode(
  text: string,
  mode: "light" | "dark",
): Record<string, string> {
  const values: Record<string, string> = {};
  let inside = false;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inside = line.startsWith(`${mode}:`);
    else if (inside) {
      const match = /^ {2}([a-z0-9-]+):\s*"(#[0-9a-f]{6})"/i.exec(line);
      if (match) values[match[1]] = match[2].toLowerCase();
    }
  }
  return values;
}
