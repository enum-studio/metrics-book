import { DEFAULT_NUMBER_BRAND, type NumberBrand } from "@metrics-book/charts";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { validZone } from "../services/source-period.js";
import {
  BRAND_FILE_TYPES,
  BRAND_PREFIX,
  FONT_NAME,
  FONT_TYPES,
  PROJECT_STYLESHEET,
  SIGN_IN_MEDIA,
  SIGN_IN_VIDEO,
} from "./paths.js";

/** The size mb brand holds an image to; a bigger file was not made by mb build. */
export const MAX_FILE_BYTES = 1024 * 1024;
// The project's own font files (at most 16, brand.assets.FONT_MAX_FILES) and the
// pinned faces mb build ships beside them (at most 8: three roles, atkinson's four).
const MAX_FONT_FILES = 24;
/** The sign-in video's limit (brand/media.py in the CLI): 4 MiB. */
export const MAX_VIDEO_BYTES = 4 * MAX_FILE_BYTES;

/**
 * What each sign-in photo or video starts with. The type it is sent as is the
 * name's, never sniffed; a file whose bytes disagree was not made by mb build.
 */
const MEDIA_STARTS: Readonly<Record<string, (body: Uint8Array) => boolean>> = {
  "sign-in.jpg": (body) =>
    body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff,
  "sign-in.png": (body) =>
    Buffer.from(body.subarray(0, 8)).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ),
  "sign-in.webp": (body) =>
    ascii(body, 0, 4) === "RIFF" && ascii(body, 8, 12) === "WEBP",
  "sign-in.mp4": (body) => ascii(body, 4, 8) === "ftyp",
};

function ascii(body: Uint8Array, start: number, end: number): string {
  return Buffer.from(body.subarray(start, end)).toString("latin1");
}

/** Where mb build bakes the brand under the project's root: root's, so a change is a new image. */
export const BRAND_FOLDER = "brand";

export const WEEK_STARTS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export type Mode = "light" | "dark";

const MODES_RULE = "must offer light, dark or both";
const mode = z.enum(["light", "dark"], { error: MODES_RULE });
const FONT_RULE = `must name at most ${String(MAX_FONT_FILES)} checked font files`;
const text = () => z.string({ error: "is not text" });

/**
 * The brand document the api serves at /brand/brand.json, as mb build writes
 * it: the one description of its shape. loadBrand validates with it, and
 * GET /api/v1/brand.schema.json serves its JSON schema. Keys the api does not
 * read, such as the look's tokens, pass through, so a client may rely on the
 * keys named here and nothing else.
 */
export const brandDocumentSchema = z.looseObject(
  {
    name: text().describe("The project's name."),
    modes: z
      .union([z.tuple([mode]), z.tuple([mode, mode])], { error: MODES_RULE })
      .refine((modes) => new Set(modes).size === modes.length, MODES_RULE)
      .describe("The colour modes the brand offers, each at most once."),
    default_mode: z.enum(["system", "light", "dark"], {
      error: "must be system, light or dark",
    }),
    font_files: z
      .array(z.string().regex(FONT_NAME, FONT_RULE), { error: FONT_RULE })
      .max(MAX_FONT_FILES, FONT_RULE)
      .describe("The font files served under /brand/fonts/."),
    locale: text(),
    currency: text(),
    week_starts: z.enum(WEEK_STARTS, {
      error: "is not one of the seven weekdays",
    }),
    time_zone: text()
      .refine(validZone, "is not an IANA time zone")
      .optional()
      .describe(
        "The IANA time zone the project's days end in, UTC without one.",
      ),
    sign_in_line: text(),
    support: text()
      .refine(
        (value) => value === "" || isSupportLink(value),
        "is not a plain https: or mailto: link",
      )
      .describe("An https: or mailto: link, or an empty string."),
    statement_footer: text()
      .optional()
      .describe("The line printed at the foot of a printed statement."),
    own_logo: z
      .boolean()
      .optional()
      .describe("True when paths.logo is the project's own."),
    own_logo_light: z
      .boolean()
      .optional()
      .describe("True when the project has a logo file of its own."),
    own_logo_dark: z
      .boolean()
      .optional()
      .describe("True when the project has a logo-dark file of its own."),
    paths: z
      .record(z.string(), z.string({ error: "names no file the api serves" }), {
        error: "is not an object",
      })
      .describe(
        "Roles such as mark, mark_dark, logo and favicon, each a path under /brand/.",
      ),
    components: z.looseObject({}).optional(),
    styles: z
      .object(
        {
          url: z.string(),
          digest: z
            .string()
            .regex(/^[0-9a-f]{64}$/, "is not a SHA-256 in lower case"),
        },
        { error: "is not a url and a digest" },
      )
      .optional()
      .describe(
        "The project's stylesheet for its pages: its path under /brand/, and the SHA-256 of the file. Left out when the project has none.",
      ),
  },
  { error: "is not an object" },
);

export type BrandFile = { body: Uint8Array<ArrayBuffer>; type: string };

/**
 * The sign-in page's brand panel (stack.yml components.sign_in); headline is
 * its lines, and image and video are paths under /brand/, or null. All empty:
 * the page keeps the core's picture.
 */
export type SignIn = {
  eyebrow: string;
  headline: readonly string[];
  line: string;
  image: string | null;
  /** Only with an image, which is its poster. */
  video: string | null;
  /** False: the video loops with no pause button (components.sign_in.pause_button). */
  pauseButton: boolean;
  /** "none": the panel is drawn edge to edge, the page split in half (components.sign_in.inset). */
  inset: "normal" | "none";
};

/** What the api shows of the project's brand; files is the whole of what it serves. */
export type Brand = NumberBrand & {
  modes: readonly [Mode, ...Mode[]];
  defaultMode: "system" | "light" | "dark";
  fontFiles: readonly string[];
  name: string;
  weekStarts: string;
  /** The IANA time zone the project's days end in. */
  timeZone: string;
  signInLine: string;
  /** An https: or mailto: link, or "". */
  support: string;
  /** Paths under /brand/ of the mark in each mode, or null when there is none. */
  mark: string | null;
  markDark: string | null;
  /** The project's logo for a light ground, or null when it has none. */
  logo: string | null;
  /**
   * The project's logo for a dark ground: its dark variant, else the logo, or
   * null when the project has no logo of its own.
   */
  logoOnDark: string | null;
  signIn: SignIn;
  /** The brand's gradient strip across the top (components.strip). */
  strip: boolean;
  /** The project's stylesheet for its pages, or null when it has none. */
  styles: ProjectStyles | null;
  files: ReadonlyMap<string, BrandFile>;
};

/** Where the project's stylesheet is, its digest in the query so no cache holds an old one. */
export type ProjectStyles = { url: string; digest: string };

/** Metrics Book with no brand folder. Tests start from it; it serves no project file. */
export const DEFAULT_BRAND: Brand = {
  ...DEFAULT_NUMBER_BRAND,
  modes: ["light", "dark"],
  defaultMode: "system",
  fontFiles: [],
  name: "Metrics Book",
  weekStarts: "monday",
  timeZone: "UTC",
  signInLine: "",
  support: "",
  mark: null,
  markDark: null,
  logo: null,
  logoOnDark: null,
  signIn: {
    eyebrow: "",
    headline: [],
    line: "",
    image: null,
    video: null,
    pauseButton: true,
    inset: "normal",
  },
  strip: false,
  styles: null,
  files: new Map(),
};

/**
 * Reads the folder mb build baked, once at start: each file the map names that
 * is there, and nothing else. A link, a folder or a file over the limit stops
 * the start rather than being served, and so does a brand.json that names a
 * file the folder lacks.
 */
export function loadBrand(projectRoot: string): Brand {
  const folder = join(projectRoot, BRAND_FOLDER);
  const files = new Map<string, BrandFile>();
  for (const [name, type] of Object.entries(BRAND_FILE_TYPES)) {
    const path = join(folder, name);
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found === undefined) continue;
    if (!found.isFile())
      throw new Error(`${path} is not a plain file: rebuild with mb build`);
    const most = name === SIGN_IN_VIDEO ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
    if (found.size > most)
      throw new Error(
        `${path} is ${String(found.size)} bytes, over ${String(most)}: rebuild with mb build`,
      );
    const body = new Uint8Array(readFileSync(path));
    if (MEDIA_STARTS[name]?.(body) === false)
      throw new Error(
        `${path} is not the ${type} its name says: rebuild with mb build`,
      );
    files.set(name, { body, type });
  }
  const json = files.get("brand.json");
  if (json === undefined)
    throw new Error(
      `${join(folder, "brand.json")} is missing: mb build bakes it into the api image`,
    );
  const brand = settingsOf(Buffer.from(json.body).toString("utf8"), files);
  if (brand.fontFiles.length) {
    const fonts = join(folder, "fonts");
    if (!lstatSync(fonts).isDirectory())
      throw new Error("brand fonts must be a plain directory");
    for (const name of brand.fontFiles) {
      const path = join(fonts, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 2 * MAX_FILE_BYTES)
        throw new Error("brand font must be a plain file of at most 2 MiB");
      const extension = name.slice(name.lastIndexOf(".") + 1);
      const type = FONT_TYPES[extension];
      if (type === undefined) throw new Error("brand font type missing");
      files.set(`fonts/${name}`, {
        body: new Uint8Array(readFileSync(path)),
        type,
      });
    }
  }
  return brand;
}

// No %, which a mail client decodes into a header line.
const MAILTO = /^mailto:[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
// No userinfo, which would hide the real host behind a familiar one.
const HTTPS = /^https:\/\/[^/?#@\s]+(?:[/?#]\S*)?$/;
// What the CLI's UNSAFE refuses (brand/check.py): no quote, angle bracket,
// backslash, white space or control character, which a URL parser may read
// as something else.
const UNSAFE = /[<>"'\\\s\x00-\x1f\x7f]/;

// What the CLI refuses in a line of text (brand/look.py CONTROL).
// A panel's text also holds no Unicode format character (Cf: the
// bidirectional controls, zero-width joiners), as brand/look.py FORMAT.
const CONTROL = /[\x00-\x1f\x7f-\x9f\p{Cf}]/u;
// The most characters and line breaks of each sign-in text (brand/look.py SIGN_IN_TEXT).
const SIGN_IN_TEXT = {
  eyebrow: [40, 0],
  headline: [80, 1],
  line: [120, 0],
} as const;

/**
 * The components the api draws, as mb build writes them (brand/look.py), and
 * today's look for a brand.json from before a key was added.
 */
function componentsOf(
  value: unknown,
  fail: (field: string, rule: string) => never,
): { signIn: Omit<SignIn, "image" | "video">; strip: boolean } {
  const entry = (name: string): Record<string, unknown> => {
    const found: unknown =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)[name]
        : undefined;
    if (found === undefined) return {};
    if (typeof found !== "object" || found === null || Array.isArray(found))
      return fail(`components.${name}`, "is not an object");
    return found as Record<string, unknown>;
  };
  const signIn = entry("sign_in");
  const text = (key: keyof typeof SIGN_IN_TEXT): string => {
    const given = signIn[key] ?? "";
    const [most, breaks] = SIGN_IN_TEXT[key];
    // Code points, as mb check counts them (brand/look.py): an emoji is one.
    if (
      typeof given !== "string" ||
      Array.from(given).length > most ||
      given.split("\n").length - 1 > breaks ||
      given.split("\n").some((line) => CONTROL.test(line))
    )
      return fail(
        `components.sign_in.${key}`,
        `is not 0 to ${String(most)} characters of plain text`,
      );
    return given;
  };
  const strip = entry("strip").style ?? "none";
  if (strip !== "none" && strip !== "gradient")
    fail("components.strip.style", "is not none or gradient");
  const pauseButton = signIn.pause_button ?? true;
  if (typeof pauseButton !== "boolean")
    fail("components.sign_in.pause_button", "is not true or false");
  const inset = signIn.inset ?? "normal";
  if (inset !== "normal" && inset !== "none")
    fail("components.sign_in.inset", "is not normal or none");
  const headline = text("headline");
  return {
    signIn: {
      eyebrow: text("eyebrow"),
      headline: headline === "" ? [] : headline.split("\n"),
      line: text("line"),
      pauseButton,
      inset,
    },
    strip: strip === "gradient",
  };
}

/** The rule mb check and mb build hold a support contact to (brand/check.py). */
function isSupportLink(value: string): boolean {
  if (UNSAFE.test(value)) return false;
  if (MAILTO.test(value)) return true;
  const url = HTTPS.test(value) ? URL.parse(value) : null;
  return url !== null && url.protocol === "https:" && url.hostname !== "";
}

/**
 * The project's stylesheet, held to the digest mb build wrote beside it: a file
 * that is not the one the build checked, or one brand.json does not name, stops
 * the start rather than being served.
 */
function stylesOf(
  named: { url: string; digest: string } | undefined,
  files: ReadonlyMap<string, BrandFile>,
  fail: (field: string, rule: string) => never,
): ProjectStyles | null {
  const file = files.get(PROJECT_STYLESHEET);
  if (named === undefined && file === undefined) return null;
  if (named === undefined || file === undefined)
    return fail("styles", `and ${PROJECT_STYLESHEET} are not both there`);
  const digest = createHash("sha256").update(file.body).digest("hex");
  if (named.digest !== digest)
    return fail("styles.digest", `is not that of ${PROJECT_STYLESHEET}`);
  const url = `${BRAND_PREFIX}${PROJECT_STYLESHEET}?v=${digest.slice(0, 16)}`;
  if (named.url !== url) return fail("styles.url", `is not ${url}`);
  return { url, digest };
}

function settingsOf(
  text: string,
  files: ReadonlyMap<string, BrandFile>,
): Brand {
  const fail = (field: string, rule: string): never => {
    throw new Error(`brand.json ${field} ${rule}: rebuild with mb build`);
  };
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return fail("", "is not JSON");
  }
  // The document's shape has one description, brandDocumentSchema, which
  // GET /api/v1/brand.schema.json also serves. What depends on the baked
  // files (paths, media, components) is checked against them below.
  const parsed = brandDocumentSchema.safeParse(document);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return fail(
      issue === undefined || issue.path.length === 0
        ? "document"
        : issue.path.join("."),
      issue?.message ?? "is not a brand document",
    );
  }
  const root = parsed.data;
  const {
    modes,
    default_mode: defaultMode,
    font_files: fontFiles,
    support,
    week_starts: weekStarts,
    time_zone: timeZone = "UTC",
    paths,
  } = root;
  const path = (role: string): string | null => {
    const value = paths[role];
    if (value === undefined) return null;
    if (
      !value.startsWith(BRAND_PREFIX) ||
      !files.has(value.slice(BRAND_PREFIX.length))
    )
      return fail(`paths.${role}`, "names no file the api serves");
    return value;
  };
  const media = (key: "image" | "video"): string | null => {
    const found = path(`sign_in_${key}`);
    const name = found?.slice(BRAND_PREFIX.length);
    if (
      name !== undefined &&
      (!Object.hasOwn(SIGN_IN_MEDIA, name) ||
        (name === SIGN_IN_VIDEO) !== (key === "video"))
    )
      fail(`paths.sign_in_${key}`, `is not a sign-in ${key}`);
    return found;
  };
  const image = media("image");
  const video = media("video");
  if (video !== null && image === null)
    fail("paths.sign_in_video", "comes without a sign-in image, its poster");
  const components = componentsOf(root.components, fail);
  const own = root.own_logo === true;
  const logo = path("logo");
  const logoDark = path("logo_dark") ?? logo;
  return {
    modes,
    defaultMode,
    fontFiles,
    locale: root.locale,
    currency: root.currency,
    weekStarts,
    timeZone,

    name: root.name,
    signInLine: root.sign_in_line,
    support,
    mark: path("mark"),
    markDark: path("mark_dark"),
    // paths.logo and paths.logo_dark name the core's logo when the project
    // has none: the corner draws one only when the brand says it is the
    // project's own, else the mark and name. An older brand.json has no
    // such key, which reads as false.
    logo: own ? logo : null,
    logoOnDark: own ? logoDark : null,
    ...components,
    signIn: { ...components.signIn, image, video },
    styles: stylesOf(root.styles, files, fail),
    files,
  };
}
