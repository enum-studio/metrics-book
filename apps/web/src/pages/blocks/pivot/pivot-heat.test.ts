import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(HERE, "../../../../../..");
const css = readFileSync(resolve(HERE, "pivot.css"), "utf8");

type Colour = [number, number, number];

/** Each core palette's roles by mode, as the api serves them in palette.css. */
function corePalettes(): Record<
  string,
  Record<string, Record<string, string>>
> {
  const script = [
    "import json",
    "from metrics_book.palettes.render import stylesheet",
    "from metrics_book.palettes.resolve import CORE, resolve",
    "print(json.dumps({f.stem: stylesheet(resolve(f.stem))",
    "  for f in sorted(CORE.glob('*.yml'))}))",
  ].join("\n");
  const sheets = JSON.parse(
    execFileSync("uv", ["run", "python", "-c", script], {
      cwd: REPOSITORY,
      encoding: "utf8",
    }),
  ) as Record<string, string>;
  const read = (sheet: string, selector: string) =>
    Object.fromEntries(
      [
        ...(
          sheet.match(
            new RegExp(`${selector.replace(".", "\\.")} \\{([^}]*)\\}`, "u"),
          )?.[1] ?? ""
        ).matchAll(/--mb-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/gu),
      ].map((match) => [match[1] ?? "", match[2] ?? ""]),
    );
  return Object.fromEntries(
    Object.entries(sheets).map(([name, sheet]) => [
      name,
      { light: read(sheet, ":root"), dark: read(sheet, ".dark") },
    ]),
  );
}

const linear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const toLinear = (hex: string): Colour => [
  linear(parseInt(hex.slice(1, 3), 16) / 255),
  linear(parseInt(hex.slice(3, 5), 16) / 255),
  linear(parseInt(hex.slice(5, 7), 16) / 255),
];
const oklab = ([r, g, b]: Colour): Colour => {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};
const fromOklab = ([lightness, a, b]: Colour): Colour => {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (value: number) => Math.min(1, Math.max(0, value));
  return [
    clip(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clip(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clip(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
};
const luminance = ([r, g, b]: Colour) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const contrast = (one: Colour, two: Colour) => {
  const [high = 0, low = 0] = [luminance(one), luminance(two)].sort(
    (left, right) => right - left,
  );
  return (high + 0.05) / (low + 0.05);
};
/** CSS color-mix(in oklab, first percent, second): the same as the sheet writes. */
const mix = (first: Colour, percent: number, second: Colour): Colour => {
  const a = oklab(first);
  const b = oklab(second);
  return fromOklab(
    a.map(
      (value, at) => value * percent + (b[at] ?? 0) * (1 - percent),
    ) as Colour,
  );
};

/** The mix each of the seven steps asks for, read from the sheet. */
const stepPercents = [...Array(7).keys()].map((step) => {
  const match = new RegExp(
    `td\\[data-step="${String(step)}"\\] \\{\\s*--mb-pivot-heat: ([\\d.]+)%`,
    "u",
  ).exec(css);
  if (!match?.[1]) throw new Error(`No heat for step ${String(step)}`);
  return Number(match[1]) / 100;
});

/** The ramp ends each mode's rule names, resolved against that mode's roles. */
function ends(roles: Record<string, string>, mode: "light" | "dark") {
  const role = (name: string) => toLinear(roles[name] ?? "#000000");
  const rule = (selector: string) =>
    new RegExp(`${selector} \\{([^}]*)\\}`, "u").exec(css)?.[1] ?? "";
  const high = (block: string) => {
    const found =
      /--mb-pivot-high:\s*color-mix\(\s*in oklab,\s*var\(--mb-([a-z0-9-]+)\) (\d+)%,\s*var\(--mb-([a-z0-9-]+)\)\s*\)/u.exec(
        block,
      );
    if (!found?.[1] || !found[2] || !found[3])
      throw new Error("The high end is not a mix of two roles");
    return mix(role(found[1]), Number(found[2]) / 100, role(found[3]));
  };
  const low = (block: string) => {
    const found = /--mb-pivot-low:\s*var\(--mb-([a-z0-9-]+)\)/u.exec(block);
    if (!found?.[1]) throw new Error("The low end is not a role");
    return role(found[1]);
  };
  const block = rule(
    mode === "dark" ? "\\.dark \\.mb-pivot" : "\\n\\.mb-pivot",
  );
  return { low: low(block), high: high(block) };
}

describe("the pivot's heat steps", () => {
  const palettes = corePalettes();

  it("covers the five core palettes", () => {
    expect(Object.keys(palettes).sort()).toEqual([
      "bottle",
      "fjord",
      "graphite",
      "harbor",
      "iris",
    ]);
  });

  for (const mode of ["light", "dark"] as const) {
    it(`tells adjacent steps apart and keeps the ink readable in ${mode} mode`, () => {
      for (const [name, modes] of Object.entries(palettes)) {
        const roles = modes[mode] ?? {};
        const { low, high } = ends(roles, mode);
        const grounds = stepPercents.map((percent) => mix(high, percent, low));
        const ink = toLinear(roles.ink ?? "#000000");
        grounds.forEach((ground, step) => {
          expect(
            contrast(ink, ground),
            `${name} ${mode} step ${String(step)} ink`,
          ).toBeGreaterThanOrEqual(4.5);
          const before = grounds[step - 1];
          if (before)
            expect(
              Math.abs(oklab(ground)[0] - oklab(before)[0]),
              `${name} ${mode} step ${String(step - 1)} to ${String(step)}`,
            ).toBeGreaterThanOrEqual(0.04);
        });
      }
    });
  }
});
