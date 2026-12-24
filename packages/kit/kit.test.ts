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

describe("kit.css", () => {
  it("fits the 14 KB budget minified", () => {
    const size = minified(kit).length;
    expect(size).toBeLessThanOrEqual(14 * 1024);
  });

  it("refuses the budget test a sheet that is too big", () => {
    expect(minified(kit.repeat(4)).length).toBeGreaterThan(14 * 1024);
  });

  it("holds no url(), @import or colour literal", () => {
    expect(kit).not.toMatch(/url\(/i);
    expect(kit).not.toMatch(/@import/i);
    expect(kit).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(kit).not.toMatch(/\b(rgba?|hsla?|oklch|lab)\(/i);
  });

  // Literals where a token belongs: one definition, the kit's own checker
  // (apps/cli/src/metrics_book/kit/checks.py, reading properties.json),
  // which apps/cli/tests/kit/test_kit_checks.py runs over this file.

  it("names only --mb- tokens the look and the palette define", () => {
    const named = new Set(kit.match(/--mb-[a-z0-9-]+/g));
    const known =
      /^--mb-(page|surface(-raised)?|sunken|ink(-secondary|-muted)?|border|input|accent(-ink|-soft)?|warning(-soft)?|better(-soft)?|worse(-soft)?|chart-(text|grid|axis)|current|previous|plan|type-[a-z]+|leading-[a-z]+|font-(text|display|numbers|labels)|label-(case(-kpi)?|tracking(-kpi)?)|weight-(heading|kpi)|selected-(ground|ink)|ring|space-[1-8]|density-(row|pad|gap)|radius-(control|button|card|chip|pane|pill|circle|table)|shadow-(card|pane|table)|table-(head|row|ink|weight|label)|state-[a-z-]+|focus-(width|offset)|duration-(short|medium)|ease|tooltip-(ground|ink))$/;
    expect([...named].filter((name) => !known.test(name))).toEqual([]);
  });

  it("styles no bare element, so an app that links it loses nothing", () => {
    type Part = {
      type: string;
      kind?: string;
      name?: string;
      selectors?: Part[][];
    };
    // A class of the kit's in the selector, or in every arm of an :is/:where.
    const held = (selector: Part[]): boolean =>
      selector.some(
        (part) =>
          (part.type === "class" && part.name?.startsWith("mb-")) ||
          (["is", "where"].includes(part.kind ?? "") &&
            part.selectors?.every(held)),
      );
    const bare: string[] = [];
    transform({
      filename: "kit.css",
      code: Buffer.from(kit),
      visitor: {
        Rule: {
          style(rule) {
            for (const selector of rule.value.selectors)
              if (!held(selector as unknown as Part[]))
                bare.push(JSON.stringify(selector));
          },
        },
      },
    });
    expect(bare).toEqual([]);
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
    expect(manifest.components).toHaveLength(13);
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
