import { html } from "hono/html";
import type { Brand, SignIn } from "./load.js";
import { ACCESS_STYLESHEET, BRAND_PREFIX } from "./paths.js";

/**
 * The api's own pages load nothing but the brand's files, which is how they
 * show the mark and the favicons: images from this site's /brand/ and nowhere
 * else, and the stylesheets by their exact names. No inline style passes.
 * Only the sign-in page (`fonts`) takes look.css and the brand's fonts from
 * /brand/fonts/, which look.css names: the consent and device pages, where a
 * person grants a client access, keep the system's type and no font-src.
 * Sent after the api's policy (security-headers.ts), so it can only tighten
 * it. baseUrl is PUBLIC_BASE_URL.
 */
export function pageContentSecurityPolicy(
  baseUrl: URL,
  { fonts = false }: { fonts?: boolean } = {},
): string {
  const folder = `${baseUrl.origin}${BRAND_PREFIX}`;
  return fonts
    ? `default-src 'none'; style-src ${folder}${ACCESS_STYLESHEET} ${folder}palette.css ${folder}look.css; img-src ${folder}; font-src ${folder}fonts/; frame-ancestors 'none'`
    : `default-src 'none'; style-src ${folder}${ACCESS_STYLESHEET} ${folder}palette.css; img-src ${folder}; frame-ancestors 'none'`;
}

const ICONS = [
  { file: "favicon.svg", rel: "icon", type: "image/svg+xml", sizes: "any" },
  {
    file: "favicon.ico",
    rel: "icon",
    type: "image/vnd.microsoft.icon",
    sizes: "16x16 32x32 48x48",
  },
  {
    file: "apple-touch-icon.png",
    rel: "apple-touch-icon",
    type: "image/png",
    sizes: "180x180",
  },
] as const;

/** What a page shows of the brand, with every address already made. */
export type Branding = {
  name: string;
  signInLine: string;
  support: string;
  mark: string | null;
  markDark: string | null;
  /** The logo the sign-in page's dark brand panel shows, or null. */
  logoOnDark: string | null;
  signIn: SignIn;
  strip: boolean;
  icons: readonly (typeof ICONS)[number][];
  /** The palette first: access.css hands its dark roles back in light mode,
   * and, on the sign-in page, look.css's fonts and radii before access.css
   * reads them. */
  stylesheets: readonly string[];
  /** Absolute, under PUBLIC_BASE_URL: a crawler reads it from another site. */
  socialImage: string | null;
  /** The policy the pages are sent with. */
  contentSecurityPolicy: string;
};

/**
 * What a page shows of the brand, made once at start; baseUrl is
 * PUBLIC_BASE_URL. `fonts` is for the sign-in page alone: it links look.css
 * and its policy lets in /brand/fonts/.
 */
export const pageBrand = (
  brand: Brand,
  baseUrl: URL,
  { fonts = false }: { fonts?: boolean } = {},
): Branding => ({
  name: brand.name,
  signInLine: brand.signInLine,
  support: brand.support,
  mark: brand.mark,
  markDark: brand.markDark,
  logoOnDark: brand.logoOnDark,
  signIn: brand.signIn,
  strip: brand.strip,
  contentSecurityPolicy: pageContentSecurityPolicy(baseUrl, { fonts }),
  icons: ICONS.filter(({ file }) => brand.files.has(file)),
  stylesheets: [
    ...(brand.files.has("palette.css") ? ["palette.css"] : []),
    ...(fonts && brand.files.has("look.css") ? ["look.css"] : []),
    ACCESS_STYLESHEET,
  ],
  socialImage: brand.files.has("social.png")
    ? new URL(`${BRAND_PREFIX}social.png`, baseUrl).href
    : null,
});

/** The head of a page: its title, the favicons and the tags a shared link is drawn from. */
export function brandHead(brand: Branding, title: string) {
  return html`<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    ${brand.stylesheets.map(
      (file) => html`<link rel="stylesheet" href="${BRAND_PREFIX}${file}" />`,
    )}
    ${brand.icons.map(
      ({ file, rel, type, sizes }) =>
        html`<link
          rel="${rel}"
          href="${BRAND_PREFIX}${file}"
          type="${type}"
          sizes="${sizes}"
        />`,
    )}
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="${brand.name}" />
    <meta property="og:title" content="${title}" />
    ${
      brand.socialImage === null
        ? ""
        : html`<meta property="og:image" content="${brand.socialImage}" />
            <meta property="og:image:width" content="1200" />
            <meta property="og:image:height" content="630" />`
    }`;
}

/** The mark, the dark one under a dark colour scheme; nothing without one. */
export function brandMark(brand: Branding) {
  const mark =
    brand.mark === null
      ? ""
      : html`<img src="${brand.mark}" alt="" width="40" height="40" />`;
  return brand.mark === null || brand.markDark === null
    ? mark
    : html`<picture>
        <source
          media="(prefers-color-scheme: dark)"
          srcset="${brand.markDark}"
        />
        ${mark}
      </picture>`;
}

/** Who asks, as an icon, joined to the mark: nothing to join without a mark. */
export function joinedMarks(brand: Branding, asking: unknown) {
  return brand.mark === null
    ? ""
    : html`<div class="marks">
        <span class="tile">${asking}</span>
        <span class="join"></span>
        <span class="tile"> ${brandMark(brand)} </span>
      </div>`;
}

/** The sign-in line, unless the page shows it already, and the support contact, where the brand has them. */
export function brandNotes(brand: Branding, line = true) {
  return html`${!line || brand.signInLine === "" ? "" : html`<p>${brand.signInLine}</p>`}
  ${
    brand.support === ""
      ? ""
      : html`<p>
          Need help?
          <a href="${brand.support}"
            >${brand.support.replace(/^mailto:/, "")}</a
          >
        </p>`
  }`;
}
