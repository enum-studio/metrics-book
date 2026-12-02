import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>`;
/** The eight bytes every PNG starts with: the api serves a file as the map says, never by looking at it. */
export const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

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
