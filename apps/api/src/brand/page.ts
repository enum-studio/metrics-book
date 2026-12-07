import { html } from "hono/html";
import type { Brand, SignIn } from "./load.js";
import { ACCESS_STYLESHEET, BRAND_PREFIX } from "./paths.js";

/** The project's look (radii, fonts: mb build's look.css), read after access.css so it wins. */
export const LOOK_STYLESHEET = "look.css";

/**
 * The api's own pages load nothing but the brand's files, which is how they
 * show the mark, the favicons, the sign-in photo and the project's look:
 * images from this site's /brand/ and nowhere else, the three stylesheets by
 * their exact names, and the fonts mb build checked from /brand/fonts/, as the
 * report frame loads them (spa/report-frame.ts). A brand with a sign-in video
 * adds media from /brand/ and nothing wider; without one, no media loads. No
 * inline style and no script passes. Sent after the api's policy
 * (security-headers.ts), so it can only tighten it. baseUrl is
 * PUBLIC_BASE_URL.
 */
export function pageContentSecurityPolicy(
  baseUrl: URL,
  { video = false }: { video?: boolean } = {},
): string {
  const folder = `${baseUrl.origin}${BRAND_PREFIX}`;
  const media = video ? `; media-src ${folder}` : "";
  return `default-src 'none'; style-src ${folder}${ACCESS_STYLESHEET} ${folder}palette.css ${folder}${LOOK_STYLESHEET}; font-src ${folder}fonts/; img-src ${folder}${media}; frame-ancestors 'none'`;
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
  /**
   * The palette first: access.css hands its dark roles back in light mode.
   * The look last: its radii and fonts replace access.css's defaults.
   */
  stylesheets: readonly string[];
  /** Absolute, under PUBLIC_BASE_URL: a crawler reads it from another site. */
  socialImage: string | null;
  /** The policy consent and device pages are sent with: no media. */
  contentSecurityPolicy: string;
  /** The sign-in page's policy: the same, plus /brand/ media when a video is set. */
  signInContentSecurityPolicy: string;
};

/** What a page shows of the brand, made once at start; baseUrl is PUBLIC_BASE_URL. */
export const pageBrand = (brand: Brand, baseUrl: URL): Branding => ({
  name: brand.name,
  signInLine: brand.signInLine,
  support: brand.support,
  mark: brand.mark,
  markDark: brand.markDark,
  logoOnDark: brand.logoOnDark,
  signIn: brand.signIn,
  strip: brand.strip,
  contentSecurityPolicy: pageContentSecurityPolicy(baseUrl),
  signInContentSecurityPolicy: pageContentSecurityPolicy(baseUrl, {
    video: brand.signIn.video !== null,
  }),
  icons: ICONS.filter(({ file }) => brand.files.has(file)),
  stylesheets: [
    ...(brand.files.has("palette.css") ? ["palette.css"] : []),
    ACCESS_STYLESHEET,
    ...(brand.files.has(LOOK_STYLESHEET) ? [LOOK_STYLESHEET] : []),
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

/** The sign-in line and the support contact, where the brand has them. */
export function brandNotes(brand: Branding) {
  return html`${brand.signInLine === "" ? "" : html`<p>${brand.signInLine}</p>`}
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
