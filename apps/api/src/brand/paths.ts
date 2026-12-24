/** Where the brand is served, and the one content type of each file. */
export const BRAND_PREFIX = "/brand/";

const SVG = "image/svg+xml";
const PNG = "image/png";
export const CSS = "text/css; charset=utf-8";

/**
 * The sign-in panel's photo and video (components.sign_in.image and .video),
 * under the one name mb build gives each kind (brand/media.py in the CLI).
 */
export const SIGN_IN_MEDIA: Readonly<Record<string, string>> = {
  "sign-in.jpg": "image/jpeg",
  "sign-in.png": PNG,
  "sign-in.webp": "image/webp",
  "sign-in.mp4": "video/mp4",
};
/** The video: served in ranges, and the only brand file over 1 MiB. */
export const SIGN_IN_VIDEO = "sign-in.mp4";

/**
 * The project's styles.css as mb build read, checked and wrote it again, in the
 * core's layer and scope. Public, as every brand file is: it holds colours,
 * sizes and class names. The access pages neither link it nor allow it (page.ts).
 */
export const PROJECT_STYLESHEET = "project.css";

/**
 * The only files the api serves from the brand folder, each with the type it
 * is sent as. A request path is never joined onto a folder and a type is never
 * sniffed: a request is matched against these names, so a file that is not
 * named here is not served, whatever is planted next to the real ones.
 */
export const BRAND_FILE_TYPES: Readonly<Record<string, string>> = {
  "brand.json": "application/json; charset=utf-8",
  "palette.css": CSS,
  "look.css": CSS,
  // What a declared app links, on an origin of its own: the look alone.
  "app.css": CSS,
  [PROJECT_STYLESHEET]: CSS,
  "favicon.svg": SVG,
  "favicon.ico": "image/vnd.microsoft.icon",
  "apple-touch-icon.png": PNG,
  "icon-192.png": PNG,
  "icon-512.png": PNG,
  "icon-maskable-512.png": PNG,
  "social.png": PNG,
  ...SIGN_IN_MEDIA,
  ...Object.fromEntries(
    ["logo", "logo-dark", "mark", "mark-dark"].flatMap((role) => [
      [`${role}.svg`, SVG],
      [`${role}.png`, PNG],
    ]),
  ),
};

/**
 * The icons also served at the site's root, where a client that knows only the
 * domain looks for them: a browser asking for /favicon.ico, a favicon service
 * such as Google's, and an AI assistant drawing a connector's tile before it
 * holds a token. The same file, type and headers as under /brand/; a project
 * without the file answers 404 at both.
 */
export const ROOT_ICONS: readonly string[] = [
  "favicon.ico",
  "favicon.svg",
  "apple-touch-icon.png",
];

/** The root icons' paths, written out, for the public-paths list. */
export const ROOT_ICON_PATHS: readonly string[] = ROOT_ICONS.map(
  (name) => `/${name}`,
);

/**
 * The core's own stylesheet for the access pages (access-css.ts), served beside
 * the brand's files. It is not in the map above on purpose: the loader opens
 * only the map's names, so a project's file of this name is never read, and
 * brand.json cannot name it.
 */
export const ACCESS_STYLESHEET = "access.css";

/** Each served path, written out, for the public-paths list. */
export const BRAND_PATHS: readonly string[] = [
  ...Object.keys(BRAND_FILE_TYPES),
  ACCESS_STYLESHEET,
].map((name) => `${BRAND_PREFIX}${name}`);

export const FONT_TYPES: Readonly<Record<string, string>> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};
export const FONT_NAME =
  /^[a-z0-9]+(?:-[a-z0-9]+)*-(?:[1-9]00|regular|bold)(?:-italic)?\.(woff2|woff|ttf|otf)$/;
