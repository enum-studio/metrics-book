/**
 * The project's look in a custom block's frame (docs/specs/2026-12-07-design-kit.md,
 * K2): brand.json's `kit`, which mb build writes from the same values and pins
 * as a report's palette, look and font blocks.
 *
 * Every value is held to one rule before it is written, so a brand value can
 * neither end the frame's <style> nor its own declaration, nor load anything:
 * no `<`, `>`, `{`, `}`, `;`, `@`, backslash or control character, no comment,
 * quotes and parentheses in pairs, no CSS function but the ones a colour, a
 * size, a shadow or an easing needs, and `var()` only of another `--mb-` token,
 * with no fallback. A font stylesheet is linked only from its jsdelivr fontsource pin, with
 * its sha384 integrity hash. A project's own font file is an @font-face whose
 * address is a checked file name under the api's root-relative /brand/fonts/,
 * the address a report's font block names, and nothing else. The host puts the
 * file itself in its place before the frame draws (reports/fonts.ts).
 *
 * After the look comes the kit block: the core's kit.css (packages/kit), the
 * components a block's own HTML may use, as `mb fmt` writes it into a report.
 * It is static and the core's, and it is held to load and run nothing.
 */
import kitCss from "@metrics-book/kit/kit.css?raw";
import { OWN_FONT } from "../../../reports/fonts";

export type FontLink = { readonly href: string; readonly integrity: string };
export type FontFace = {
  readonly family: string;
  readonly src: string;
  readonly weight: string;
  readonly style: string;
};
export type FrameLook = {
  readonly tokens: Readonly<
    Partial<Record<"light" | "dark", Readonly<Record<string, string>>>>
  >;
  readonly fonts: readonly FontLink[];
  /** The project's own font files; absent in a brand.json from before them. */
  readonly faces?: readonly FontFace[];
};

/** A brand.json from before the kit: the frame gets no look. */
export const NO_LOOK: FrameLook = { tokens: {}, fonts: [] };

const NAME = /^--mb-[a-z0-9]+(?:-[a-z0-9]+)*$/;
// No brackets: an unpaired `[` opens a block that runs to the end of the sheet.
const VALUE = /^[^<>{}[\];@\\\u0000-\u001f\u007f]{1,200}$/u;
const COMMENT = /\/\*|\*\//;
// ASCII only and no `u` flag, so a look-alike such as `ſ` never folds into a name.
const FUNCTION = /([A-Za-z-]*)\(/g;
// `var()` of a kit token alone: no fallback, which could hold any function.
const TOKEN = /(?<![A-Za-z0-9_-])var\(--mb-[a-z0-9]+(?:-[a-z0-9]+)*\)/g;
const FUNCTIONS = new Set([
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "color",
  "color-mix",
  "calc",
  "clamp",
  "min",
  "max",
  "cubic-bezier",
]);
const FONT =
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/@fontsource(?:-variable)?\/[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+\/index\.css$/;
const INTEGRITY = /^sha384-[A-Za-z0-9+/]{64}$/;
// brand.look's FAMILY_NAME in quotes.
const FACE_FAMILY = /^"[A-Za-z0-9 _-]{1,64}"$/;
const FACE_SRC = new RegExp(`^${OWN_FONT}$`);
const FACE_WEIGHT = /^[1-9]00$/;
const FACE_STYLES = new Set(["normal", "italic"]);
// brand.assets.FONT_MAX_FILES.
const MAX_FACES = 16;
const MODES = ["light", "dark"] as const;
const MOTION = ["--mb-duration-short", "--mb-duration-medium"];

/**
 * Whether every quote closes and every parenthesis outside a string closes, in
 * order, so a value can neither run into the next declaration nor swallow it.
 */
function paired(value: string): boolean {
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"' || char === "'") {
      index = value.indexOf(char, index + 1);
      if (index === -1) return false;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/** The declaration of one token, refused unless name and value keep to the rule. */
function declaration(name: string, value: string): string {
  if (!NAME.test(name)) throw new Error(`brand.json kit names ${name}`);
  // A space where each token reference was, so no two names join into one.
  const functions = [...value.replace(TOKEN, " ").matchAll(FUNCTION)].map(
    (found) => (found[1] ?? "").toLowerCase(),
  );
  if (
    !VALUE.test(value) ||
    COMMENT.test(value) ||
    !paired(value) ||
    !functions.every((name) => FUNCTIONS.has(name))
  )
    throw new Error(`brand.json kit has an unsafe value for ${name}`);
  return `${name}: ${value};`;
}

function fontFace(face: FontFace): string {
  if (
    !FACE_FAMILY.test(face.family) ||
    !FACE_SRC.test(face.src) ||
    !FACE_WEIGHT.test(face.weight) ||
    !FACE_STYLES.has(face.style)
  )
    throw new Error(
      "brand.json kit names a font file that is not the project's",
    );
  return `@font-face{font-family:${face.family};src:url("${face.src}");font-weight:${face.weight};font-style:${face.style};font-display:swap}`;
}

function link(font: FontLink): string {
  if (!FONT.test(font.href) || !INTEGRITY.test(font.integrity))
    throw new Error("brand.json kit links a font that is not a pin");
  return `<link rel="stylesheet" href="${font.href}" integrity="${font.integrity}" crossorigin="anonymous">`;
}

/** brand.json's `kit`, refused when any name, value or link breaks the rule. */
export function parseLook(value: unknown): FrameLook {
  if (value === undefined) return NO_LOOK;
  const fail = (): never => {
    throw new Error("brand.json has an invalid kit");
  };
  const object = (item: unknown): object =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? item
      : fail();
  const tokens: Partial<Record<"light" | "dark", Record<string, string>>> = {};
  const modes = object(Reflect.get(object(value), "tokens"));
  for (const [mode, entries] of Object.entries(modes)) {
    const known = MODES.find((candidate) => candidate === mode) ?? fail();
    const values: Record<string, string> = {};
    for (const [name, item] of Object.entries(object(entries))) {
      if (typeof item !== "string") return fail();
      declaration(name, item);
      values[name] = item;
    }
    tokens[known] = values;
  }
  const fonts: unknown = Reflect.get(object(value), "fonts");
  if (!Array.isArray(fonts) || fonts.length > 8) return fail();
  const links = fonts.map((item: unknown): FontLink => {
    const href: unknown = Reflect.get(object(item), "href");
    const integrity: unknown = Reflect.get(object(item), "integrity");
    if (typeof href !== "string" || typeof integrity !== "string")
      return fail();
    const font = { href, integrity };
    link(font);
    return font;
  });
  const own: unknown = Reflect.get(object(value), "faces") ?? [];
  if (!Array.isArray(own) || own.length > MAX_FACES) return fail();
  const faces = own.map((item: unknown): FontFace => {
    const read = (key: string): string => {
      const found: unknown = Reflect.get(object(item), key);
      return typeof found === "string" ? found : fail();
    };
    const face = {
      family: read("family"),
      src: read("src"),
      weight: read("weight"),
      style: read("style"),
    };
    fontFace(face);
    return face;
  });
  return faces.length
    ? { tokens, fonts: links, faces }
    : { tokens, fonts: links };
}

function rule(selector: string, entries: Readonly<Record<string, string>>) {
  const lines = Object.entries(entries).map(([name, value]) =>
    declaration(name, value),
  );
  return lines.length ? `${selector}{\n${lines.join("\n")}\n}` : "";
}

/**
 * The font links and the look's <style> for the frame's head: the first mode
 * on :root, what differs in dark under .dark, which the bridge sets on the
 * frame's root, and motion stilled under reduced motion, as a report's blocks
 * write them.
 */
export function lookHead(look: FrameLook): string {
  const first = look.tokens.light ?? look.tokens.dark;
  if (first === undefined) return "";
  const dark = look.tokens.light && look.tokens.dark;
  const differs = Object.fromEntries(
    Object.entries(dark ?? {}).filter(([name, value]) => first[name] !== value),
  );
  const still = MOTION.filter((name) => name in first).map(
    (name) => `${name}: 0ms;`,
  );
  return [
    ...look.fonts.map(link),
    "<style>",
    ...(look.faces ?? []).map(fontFace),
    rule(":root", first),
    rule(".dark", differs),
    still.length
      ? `@media (prefers-reduced-motion: reduce){:root{${still.join("")}}}`
      : "",
    "</style>",
  ].join("\n");
}

// Anything that could end the <style>, load a resource or escape a character,
// and any at-rule but the four kit.css uses, which load nothing.
const UNSAFE_KIT = /<|\\|url\(|src\(|image\(|image-set\(|expression\(/iu;
const AT_RULE = /@([a-z-]*)/giu;
const AT_RULES = new Set(["media", "keyframes", "supports", "container"]);

/**
 * The kit block for the frame's head: kit.css in a <style> of its own,
 * refused when it holds anything that could end the style or load a resource.
 */
export function kitHead(css: string = kitCss): string {
  if (
    UNSAFE_KIT.test(css) ||
    [...css.matchAll(AT_RULE)].some(
      (found) => !AT_RULES.has((found[1] ?? "").toLowerCase()),
    )
  )
    throw new Error("kit.css holds markup or loads a resource");
  return `<style>\n${css}\n</style>`;
}

/*
 * For the head of a frame that runs a project's script, before the script.
 * Measured in the navigation's frame: Playwright's Firefox then looks up no host
 * that a link or a dns-prefetch hint names; Chrome looks them up all the same,
 * and X-DNS-Prefetch-Control as a header on the framed document closed nothing
 * in either. Not measured: whether the script can switch prefetch on again, and
 * the drawn block's frame, which is built the same way.
 */
export const NO_PREFETCH =
  '<meta http-equiv="x-dns-prefetch-control" content="off">';

/** The look's head, then the kit block, which draws only in the look's tokens. */
export function frameHead(look: FrameLook): string {
  const head = lookHead(look);
  return head ? `${head}\n${kitHead()}` : "";
}
