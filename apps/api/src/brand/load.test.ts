import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { bakedProject, brandJson } from "../../test/brand.js";
import { loadBrand } from "./load.js";

test("reads the baked project week start", () => {
  expect(
    loadBrand(bakedProject({}, brandJson({ week_starts: "sunday" })))
      .weekStarts,
  ).toBe("sunday");
});

test.each(["noday", "Monday", "", "sundays"])(
  "refuses invalid baked week start %s",
  (week_starts) => {
    expect(() =>
      loadBrand(bakedProject({}, brandJson({ week_starts }))),
    ).toThrow("week_starts");
  },
);

test.each([
  "../mark.svg",
  "acme-400.woff2/other",
  "Acme-400.woff2",
  "acme-400.woff2%00",
])("refuses a baked font name outside the fixed font grammar: %s", (name) => {
  expect(() =>
    loadBrand(bakedProject({}, brandJson({ font_files: [name] }))),
  ).toThrow("font_files");
});

test("loads only declared fonts, refuses links and accepts the checked 2 MiB font limit", () => {
  const name = "acme-400.woff2";
  const root = bakedProject({}, brandJson({ font_files: [name] }));
  mkdirSync(join(root, "brand/fonts"));
  writeFileSync(join(root, "brand/fonts", name), Buffer.alloc(2 * 1024 * 1024));
  writeFileSync(join(root, "brand/fonts/unlisted-400.woff2"), "planted");
  expect(loadBrand(root).files.get(`fonts/${name}`)?.type).toBe("font/woff2");
  expect(loadBrand(root).files.has("fonts/unlisted-400.woff2")).toBe(false);
  const linked = bakedProject({}, brandJson({ font_files: [name] }));
  symlinkSync(join(root, "brand/fonts"), join(linked, "brand/fonts"));
  expect(() => loadBrand(linked)).toThrow("plain");
});

const withComponents = (extra: Record<string, unknown>) =>
  brandJson({
    components: { ...brandJson().components, ...extra },
  });

test("reads the split sign-in page, the strip and the logo height", () => {
  const brand = loadBrand(
    bakedProject(
      {},
      withComponents({
        rail: { style: "dark", logo_height: 14 },
        strip: { style: "gradient" },
        sign_in: {
          layout: "split",
          eyebrow: "Acme Metrics",
          headline: "One company.\nOne source of truth.",
          line: "Every team.",
        },
      }),
    ),
  );
  expect(brand.signIn).toEqual({
    layout: "split",
    eyebrow: "Acme Metrics",
    headline: ["One company.", "One source of truth."],
    line: "Every team.",
  });
  expect(brand.strip).toBe(true);
  expect(brand.logoHeight).toBe(14);
});

test("reads a brand.json without them as today's card page", () => {
  const brand = loadBrand(bakedProject());
  expect(brand.signIn).toEqual({
    layout: "card",
    eyebrow: "",
    headline: [],
    line: "",
  });
  expect(brand.strip).toBe(false);
  expect(brand.logoHeight).toBe(24);
});

test.each([
  ["a layout", { sign_in: { layout: "hero" } }],
  ["a headline of three lines", { sign_in: { headline: "a\nb\nc" } }],
  ["a control character", { sign_in: { line: "a\u0007b" } }],
  ["an eyebrow too long", { sign_in: { eyebrow: "x".repeat(41) } }],
  ["a strip", { strip: { style: "rainbow" } }],
  ["a logo height", { rail: { style: "light", logo_height: 99 } }],
])("refuses %s mb build would not write", (_, components) => {
  expect(() => loadBrand(bakedProject({}, withComponents(components)))).toThrow(
    "brand.json components",
  );
});
