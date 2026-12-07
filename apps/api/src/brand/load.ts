import { DEFAULT_NUMBER_BRAND, type NumberBrand } from "@metrics-book/charts";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BRAND_FILE_TYPES,
  BRAND_PREFIX,
  FONT_NAME,
  FONT_TYPES,
} from "./paths.js";

/** The size mb brand holds an image to; a bigger file was not made by mb build. */
export const MAX_FILE_BYTES = 1024 * 1024;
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

function isModes(value: unknown): value is readonly [Mode, ...Mode[]] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 2 &&
    new Set(value).size === value.length &&
    value.every((mode) => mode === "light" || mode === "dark")
  );
}

export type BrandFile = { body: Uint8Array<ArrayBuffer>; type: string };

/** The sign-in page's look (stack.yml components.sign_in); headline is its lines. */
export type SignIn = {
  layout: "card" | "split";
  eyebrow: string;
  headline: readonly string[];
  line: string;
};

/** What the api shows of the project's brand; files is the whole of what it serves. */
export type Brand = NumberBrand & {
  modes: readonly [Mode, ...Mode[]];
  defaultMode: "system" | "light" | "dark";
  fontFiles: readonly string[];
  name: string;
  weekStarts: string;
  signInLine: string;
  /** An https: or mailto: link, or "". */
  support: string;
  /** Paths under /brand/ of the mark in each mode, or null when there is none. */
  mark: string | null;
  markDark: string | null;
  /** The logo for a dark ground: its dark variant, else the logo, else null. */
  logoOnDark: string | null;
  signIn: SignIn;
  /** The brand's gradient strip across the top (components.strip). */
  strip: boolean;
  /** The logo's height in px (components.rail.logo_height). */
  logoHeight: number;
  files: ReadonlyMap<string, BrandFile>;
};

/** Metrics Book with no brand folder. Tests start from it; it serves no project file. */
export const DEFAULT_BRAND: Brand = {
  ...DEFAULT_NUMBER_BRAND,
  modes: ["light", "dark"],
  defaultMode: "system",
  fontFiles: [],
  name: "Metrics Book",
  weekStarts: "monday",
  signInLine: "",
  support: "",
  mark: null,
  markDark: null,
  logoOnDark: null,
  signIn: { layout: "card", eyebrow: "", headline: [], line: "" },
  strip: false,
  logoHeight: 24,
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
    if (found.size > MAX_FILE_BYTES)
      throw new Error(
        `${path} is ${String(found.size)} bytes, over ${String(MAX_FILE_BYTES)}: rebuild with mb build`,
      );
    files.set(name, { body: new Uint8Array(readFileSync(path)), type });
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
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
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
): Pick<Brand, "signIn" | "strip" | "logoHeight"> {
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
  const layout = signIn.layout ?? "card";
  if (layout !== "card" && layout !== "split")
    fail("components.sign_in.layout", "is not card or split");
  const text = (key: keyof typeof SIGN_IN_TEXT): string => {
    const given = signIn[key] ?? "";
    const [most, breaks] = SIGN_IN_TEXT[key];
    if (
      typeof given !== "string" ||
      given.length > most ||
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
  const height = entry("rail").logo_height ?? 24;
  if (
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 12 ||
    height > 32
  )
    fail("components.rail.logo_height", "is not a whole number from 12 to 32");
  const headline = text("headline");
  return {
    signIn: {
      layout: layout === "split" ? "split" : "card",
      eyebrow: text("eyebrow"),
      headline: headline === "" ? [] : headline.split("\n"),
      line: text("line"),
    },
    strip: strip === "gradient",
    logoHeight: height,
  };
}

/** The rule mb check and mb build hold a support contact to (brand/check.py). */
function isSupportLink(value: string): boolean {
  if (UNSAFE.test(value)) return false;
  if (MAILTO.test(value)) return true;
  const url = HTTPS.test(value) ? URL.parse(value) : null;
  return url !== null && url.protocol === "https:" && url.hostname !== "";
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
  const read = (value: unknown, field: string): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : fail(field, "is not an object");
  const root = read(document, "document");
  const text_ = (field: string): string =>
    typeof root[field] === "string" ? root[field] : fail(field, "is not text");
  const modes = root.modes;
  if (!isModes(modes)) return fail("modes", "must offer light, dark or both");
  const defaultMode = root.default_mode;
  if (
    defaultMode !== "system" &&
    defaultMode !== "light" &&
    defaultMode !== "dark"
  )
    return fail("default_mode", "must be system, light or dark");
  const fontFiles: unknown = root.font_files;
  if (
    !Array.isArray(fontFiles) ||
    fontFiles.length > 16 ||
    !fontFiles.every(
      (name): name is string =>
        typeof name === "string" && FONT_NAME.test(name),
    )
  )
    return fail("font_files", "must name at most 16 checked font files");
  const support = text_("support");
  if (support !== "" && !isSupportLink(support))
    fail("support", "is not a plain https: or mailto: link");
  const weekStarts = text_("week_starts");
  if (!WEEK_STARTS.some((day) => day === weekStarts))
    fail("week_starts", "is not one of the seven weekdays");
  const paths = read(root.paths, "paths");
  const path = (role: string): string | null => {
    const value = paths[role];
    if (value === undefined) return null;
    if (
      typeof value !== "string" ||
      !value.startsWith(BRAND_PREFIX) ||
      !files.has(value.slice(BRAND_PREFIX.length))
    )
      return fail(`paths.${role}`, "names no file the api serves");
    return value;
  };
  return {
    modes,
    defaultMode,
    fontFiles,
    locale: text_("locale"),
    currency: text_("currency"),
    weekStarts,

    name: text_("name"),
    signInLine: text_("sign_in_line"),
    support,
    mark: path("mark"),
    markDark: path("mark_dark"),
    logoOnDark: path("logo_dark") ?? path("logo"),
    ...componentsOf(root.components, fail),
    files,
  };
}
