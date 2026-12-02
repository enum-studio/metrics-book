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
