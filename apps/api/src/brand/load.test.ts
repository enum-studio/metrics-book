import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  bakedProject,
  brandJson,
  PNG,
  SIGN_IN_JPEG,
  SIGN_IN_MP4,
  SVG,
} from "../../test/brand.js";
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

test("names at most 24 font files: 16 of the project's and 8 pinned", () => {
  const names = Array.from(
    { length: 25 },
    (_, index) => `acme-${String(index)}-400.woff2`,
  );
  expect(() =>
    loadBrand(bakedProject({}, brandJson({ font_files: names }))),
  ).toThrow("at most 24");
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

test("reads the sign-in panel and the strip", () => {
  const brand = loadBrand(
    bakedProject(
      {},
      withComponents({
        rail: { style: "dark", logo_height: 14 },
        strip: { style: "gradient" },
        sign_in: {
          eyebrow: "Acme Metrics",
          headline: "Numbers you trust.\nIn one place.",
          line: "For every team.",
        },
      }),
    ),
  );
  expect(brand.signIn).toEqual({
    eyebrow: "Acme Metrics",
    headline: ["Numbers you trust.", "In one place."],
    line: "For every team.",
    image: null,
    video: null,
    pauseButton: true,
    inset: "normal",
  });
  expect(brand.strip).toBe(true);
  // The rail's logo height is the SPA's, from look.css: the api never reads it.
  expect(brand).not.toHaveProperty("logoHeight");
});

test("reads a brand.json without them as no panel, so the picture stays", () => {
  const brand = loadBrand(bakedProject());
  expect(brand.signIn).toEqual({
    eyebrow: "",
    headline: [],
    line: "",
    image: null,
    video: null,
    pauseButton: true,
    inset: "normal",
  });
  expect(brand.strip).toBe(false);
});

test("counts the sign-in text in characters, as mb check does: 40 emoji make an eyebrow", () => {
  const eyebrow = "\u{1F4C8}".repeat(40);
  expect(eyebrow.length).toBe(80);
  const brand = loadBrand(
    bakedProject({}, withComponents({ sign_in: { eyebrow } })),
  );
  expect(brand.signIn.eyebrow).toBe(eyebrow);
  expect(() =>
    loadBrand(
      bakedProject(
        {},
        withComponents({ sign_in: { eyebrow: "\u{1F4C8}".repeat(41) } }),
      ),
    ),
  ).toThrow("brand.json components.sign_in.eyebrow");
});

test.each([
  ["a sign-in entry that is not an object", { sign_in: "split" }],
  [
    "a pause button that is not true or false",
    { sign_in: { pause_button: "no" } },
  ],
  ["an inset that is not normal or none", { sign_in: { inset: "wide" } }],
  ["a headline of three lines", { sign_in: { headline: "a\nb\nc" } }],
  ["a control character", { sign_in: { line: "a\u0007b" } }],
  ["a bidirectional control", { sign_in: { headline: "a\u202Eb" } }],
  ["a zero-width format character", { sign_in: { eyebrow: "a\u200Bb" } }],
  ["an eyebrow too long", { sign_in: { eyebrow: "x".repeat(41) } }],
  ["a strip", { strip: { style: "rainbow" } }],
])("refuses %s mb build would not write", (_, components) => {
  expect(() => loadBrand(bakedProject({}, withComponents(components)))).toThrow(
    "brand.json components",
  );
});

const media = (files: Record<string, Buffer>, paths: Record<string, string>) =>
  bakedProject(files, brandJson({ paths: { ...brandJson().paths, ...paths } }));

test("reads the sign-in photo and video by the paths mb build names", () => {
  const brand = loadBrand(
    media(
      { "sign-in.jpg": SIGN_IN_JPEG, "sign-in.mp4": SIGN_IN_MP4 },
      {
        sign_in_image: "/brand/sign-in.jpg",
        sign_in_video: "/brand/sign-in.mp4",
      },
    ),
  );
  expect(brand.signIn.image).toBe("/brand/sign-in.jpg");
  expect(brand.signIn.video).toBe("/brand/sign-in.mp4");
  expect(brand.files.get("sign-in.mp4")?.type).toBe("video/mp4");
  // A brand without them, and their files planted without a path: none shown.
  const planted = loadBrand(
    media({ "sign-in.jpg": SIGN_IN_JPEG, "sign-in.mp4": SIGN_IN_MP4 }, {}),
  );
  expect(planted.signIn).toMatchObject({ image: null, video: null });
});

test.each([
  [{ sign_in_video: "/brand/sign-in.mp4" }, "paths.sign_in_video"],
  [{ sign_in_image: "/brand/sign-in.mp4" }, "paths.sign_in_image"],
  [{ sign_in_image: "/brand/logo-dark.svg" }, "paths.sign_in_image"],
  [{ sign_in_image: "/brand/../stack.yml" }, "paths.sign_in_image"],
  [{ sign_in_image: "/brand/sign-in.gif" }, "paths.sign_in_image"],
  [
    {
      sign_in_image: "/brand/sign-in.jpg",
      sign_in_video: "/brand/sign-in.jpg",
    },
    "paths.sign_in_video",
  ],
])("refuses sign-in paths %j", (paths, field) => {
  const files = {
    "sign-in.jpg": SIGN_IN_JPEG,
    "sign-in.mp4": SIGN_IN_MP4,
    "logo-dark.svg": Buffer.from(SVG),
  };
  expect(() => loadBrand(media(files, paths))).toThrow(field);
});

test.each([
  ["sign-in.jpg", PNG],
  ["sign-in.png", SIGN_IN_JPEG],
  ["sign-in.webp", SIGN_IN_JPEG],
  ["sign-in.mp4", SIGN_IN_JPEG],
])("refuses %s whose first bytes are another kind", (name, body) => {
  expect(() => loadBrand(bakedProject({ [name]: body }))).toThrow(
    "rebuild with mb build",
  );
});

test("holds the photo to 1 MiB and the video to 4 MiB", () => {
  const padded = (start: Buffer, size: number) =>
    Buffer.concat([start, Buffer.alloc(size - start.length)]);
  const mib = 1024 * 1024;
  expect(() =>
    loadBrand(bakedProject({ "sign-in.jpg": padded(SIGN_IN_JPEG, mib + 1) })),
  ).toThrow("over 1048576");
  expect(
    loadBrand(
      bakedProject({ "sign-in.mp4": padded(SIGN_IN_MP4, 4 * mib) }),
    ).files.get("sign-in.mp4")?.body.length,
  ).toBe(4 * mib);
  expect(() =>
    loadBrand(
      bakedProject({ "sign-in.mp4": padded(SIGN_IN_MP4, 4 * mib + 1) }),
    ),
  ).toThrow("over 4194304");
});
