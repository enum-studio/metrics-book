import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>`;
/** The eight bytes every PNG starts with: the api serves a file as the map says, never by looking at it. */
export const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * A synthetic sign-in photo and video, made with ffmpeg for these tests: a
 * 64 by 36 JPEG of one colour, and two seconds of one colour as H.264 in MP4,
 * with no sound. The api checks only their first bytes; mb check, not the api,
 * holds a photo to its size (brand/media.py in the CLI).
 */
export const SIGN_IN_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACBAQExATFhYWFhYWGhgaGxsbGhoaGhsbGx0dHSIiIh0dHRsbHR0gICIiJSYlIyMiIyYmKCgoMDAuLjg4OkVFU//EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAABRABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIACQAQAMBIgACEQADEQD/2gAMAwEAAhEDEQA/ALoBEVQAAAAAAAAAAAAAAAAAAAAAH//Z",
  "base64",
);
export const SIGN_IN_MP4 = Buffer.from(
  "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",
  "base64",
);

/** What mb build writes into brand.json (apps/cli/src/metrics_book/dev/brand_image.py). */
export function brandJson(overrides: Record<string, unknown> = {}) {
  return {
    name: "Acme Metrics",
    font: "inter",
    modes: ["light", "dark"],
    default_mode: "system",
    density: "comfortable",
    components: {
      rail: { style: "light" },
      page: { inset: "normal" },
      kpi_tiles: { layout: "joined" },
      segmented: { style: "joined" },
      section_titles: { numbered: false },
    },
    font_files: [],
    locale: "da-DK",
    currency: "DKK",
    week_starts: "monday",
    sign_in_line: "Sign in with your Acme account.",
    support: "https://intranet.acme.example/data-help",
    paths: {
      mark: "/brand/mark.svg",
      mark_dark: "/brand/mark-dark.svg",
      favicon: "/brand/favicon.svg",
    },
    ...overrides,
  };
}

/** A project root whose brand/ folder holds what mb build bakes, plus any extra files. */
export function bakedProject(
  extra: Record<string, string | Buffer> = {},
  json: unknown = brandJson(),
): string {
  const root = mkdtempSync(join(tmpdir(), "mb-brand-"));
  const folder = join(root, "brand");
  mkdirSync(folder);
  const files: Record<string, string | Buffer> = {
    "brand.json": JSON.stringify(json),
    "palette.css": ":root { --mb-page: #ffffff; }\n",
    "mark.svg": SVG,
    "mark-dark.svg": SVG,
    "favicon.svg": SVG,
    "favicon.ico": PNG,
    "icon-192.png": PNG,
    "icon-512.png": PNG,
    "social.png": PNG,
    ...extra,
  };
  for (const [name, data] of Object.entries(files))
    writeFileSync(join(folder, name), data);
  return root;
}
