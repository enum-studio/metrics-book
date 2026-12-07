import { readFileSync } from "node:fs";
import { transform } from "lightningcss";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (name: string) =>
  readFileSync(new URL(name, import.meta.url), "utf8");
const kit = read("./kit.css");
const manifest = parse(read("./components.yml")) as {
  version: string;
  components: { class: string; variants: Record<string, unknown>[] }[];
};

/** kit.css minified by lightningcss, the minifier Vite and Tailwind use. */
const minified = (css: string) =>
  transform({ filename: "kit.css", code: Buffer.from(css), minify: true })
    .code;

/**
 * Where a token belongs: a colour, a size, a space, a face, a corner or a
 * shadow. Step 3 of the design kit puts one shared property list at
 * apps/cli/src/metrics_book/kit/properties.json; once it is on main, this
 * list is read from there instead.
 */
const TOKEN_PROPERTIES =
  /^(color|background(-color)?|border(-(top|right|bottom|left))?(-color)?|outline(-color)?|fill|stroke|font(-size|-family)?|line-height|border-radius|box-shadow|padding(-(inline|block|top|right|bottom|left))?|margin(-(top|right|bottom|left))?|(row-|column-)?gap)$/;
/**
 * What may stand beside the tokens: keywords, a weight, a factor or a mix's
 * share, a gradient's angle, and the hairlines and half steps the app draws
 * between the 4px steps.
 */
const LITERAL =
  /^(0|-?[12]px|6px|8px|10px|\d*\.?\d+%?|\d+deg|-0\.01em|-|\/|none|transparent|solid|in|srgb|oklab|at)$/;

const declarations = (css: string) =>
  [
    ...css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .matchAll(/([\w-]+)\s*:\s*([^;{}]+);/g),
  ]
    .map(([, property, value]) => ({ property, value: value.trim() }))
    .filter(({ property }) => !property.startsWith("--"));

describe("kit.css", () => {
  it("fits the 12 KB budget minified", () => {
    const size = minified(kit).length;
    expect(size).toBeLessThanOrEqual(12 * 1024);
  });

  it("refuses the budget test a sheet that is too big", () => {
    expect(minified(kit.repeat(4)).length).toBeGreaterThan(12 * 1024);
  });

  it("holds no url(), @import or colour literal", () => {
    expect(kit).not.toMatch(/url\(/i);
    expect(kit).not.toMatch(/@import/i);
    expect(kit).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(kit).not.toMatch(/\b(rgba?|hsla?|oklch|lab)\(/i);
  });

  it("writes colours, sizes, faces, corners and shadows as --mb- tokens", () => {
    const literal: string[] = [];
    for (const { property, value } of declarations(kit)) {
      if (!TOKEN_PROPERTIES.test(property)) continue;
      const rest = value
        .replace(/var\(--mb-[a-z0-9-]+\)/g, " ")
        .replace(
          /\b(calc|color-mix|radial-gradient|linear-gradient)\(/g,
          " ",
        )
        .replace(/[(),*+]/g, " ")
        .split(/\s+/)
        .filter((word) => word !== "" && !LITERAL.test(word));
      if (rest.length > 0) literal.push(`${property}: ${value}`);
    }
    expect(literal).toEqual([]);
  });

  it("names only --mb- tokens the look and the palette define", () => {
    const named = new Set(kit.match(/--mb-[a-z0-9-]+/g));
    const known =
      /^--mb-(page|surface(-raised)?|sunken|ink(-secondary|-muted)?|border|input|accent(-ink|-soft)?|warning(-soft)?|better|worse|chart-(text|grid|axis)|current|previous|plan|type-[a-z]+|leading-[a-z]+|font-(text|display|numbers|labels)|label-(case|tracking)|space-[1-8]|density-(row|pad|gap)|radius-(control|button|card|chip|pane|pill|circle)|shadow-(card|pane)|state-[a-z-]+|focus-(width|offset)|duration-(short|medium)|ease|tooltip-(ground|ink))$/;
    expect([...named].filter((name) => !known.test(name))).toEqual([]);
  });

  it("fits 74 columns, so a report's <style> holds it as prettier writes it", () => {
    const long = kit.split("\n").filter((line) => line.length > 74);
    expect(long).toEqual([]);
  });

  it("draws focus only on :focus-visible", () => {
    const focus =
      kit.match(/[^}]*:focus(?!-visible)[^{]*\{[^}]*\}/g) ?? [];
    for (const rule of focus) expect(rule).toMatch(/outline: none/);
  });
});

describe("components.yml", () => {
  it("names a class kit.css draws for every component", () => {
    expect(manifest.components).toHaveLength(12);
    for (const component of manifest.components)
      expect(kit).toContain(`.${component.class}`);
  });

  it("has the package's version", () => {
    const pkg = JSON.parse(read("./package.json")) as { version: string };
    expect(manifest.version).toBe(pkg.version);
  });

  it("draws every attribute variant it names", () => {
    for (const component of manifest.components)
      for (const variant of component.variants)
        if (typeof variant.attribute === "string")
          expect(
            kit,
            `${component.class} ${variant.attribute}`,
          ).toContain(`[${variant.attribute}=`);
  });

  it("draws every class variant it names, and each text style", () => {
    for (const component of manifest.components)
      for (const variant of component.variants)
        if (typeof variant.class === "string")
          for (const value of variant.values as string[])
            expect(kit).toContain(`.${component.class}.${value}`);
    for (const style of [
      "display",
      "title",
      "heading",
      "body",
      "ui",
      "meta",
      "label",
    ])
      expect(kit).toContain(`.mb-type-${style} {`);
  });
});
