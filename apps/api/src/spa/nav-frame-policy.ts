/**
 * The policy of GET /nav-frame, in a file with no imports so that the web's
 * tests build the same one (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

/**
 * The stylesheet `mb brand` pins for a fontsource face: one package at one
 * version (web/src/pages/blocks/custom/look.ts holds the frame to the same).
 */
const PINNED_FONT =
  /^(https:\/\/cdn\.jsdelivr\.net\/npm\/@fontsource(?:-variable)?\/[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+\/)index\.css$/;

/**
 * The folder of each pinned font among these addresses, slash and all. jsDelivr
 * publishes what each package is asked for, so naming the host would let a
 * drawing write to a package of its author's.
 */
export function pinnedFolders(hrefs: readonly string[]): string[] {
  return [
    ...new Set(hrefs.flatMap((href) => PINNED_FONT.exec(href)?.[1] ?? [])),
  ];
}

export function navPolicy(origin: string, hrefs: readonly string[]): string {
  const pinned = pinnedFolders(hrefs);
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    ["style-src", "'unsafe-inline'", ...pinned].join(" "),
    ["font-src", `${origin}/brand/fonts/`, "data:", ...pinned].join(" "),
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}
