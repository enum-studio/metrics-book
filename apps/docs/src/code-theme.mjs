// The code blocks' colours, read from packages/tokens: the ink for code, the
// third ink for comments and punctuation, the second for values and the green
// for keys, keywords and commands. Expressive Code needs literal colours to
// highlight at build time, so they come from tokens.css itself and change when
// it does. One theme per token theme; Starlight shows the one that matches.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** @param {string} css @param {string} selector */
function block(css, selector) {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`tokens.css has no "${selector}" block.`);
  const body = css.slice(start, css.indexOf("}", start));
  /** @type {Record<string, string>} */
  const values = {};
  for (const [, name, value] of body.matchAll(
    /--([a-z0-9-]+):\s*(#[0-9a-fA-F]{3,8})\s*;/g,
  ))
    values[name] = value;
  return values;
}

/** @param {string} name @param {"light" | "dark"} type @param {Record<string, string>} t */
function theme(name, type, t) {
  const pick = (/** @type {string} */ key) => {
    const value = t[key];
    if (!value)
      throw new Error(`tokens.css has no --${key} for the ${type} theme.`);
    return value;
  };
  return {
    name,
    type,
    colors: {
      "editor.background": pick("raised"),
      "editor.foreground": pick("ink"),
    },
    tokenColors: [
      { settings: { foreground: pick("ink") } },
      {
        scope: ["comment", "punctuation.definition.comment"],
        settings: { foreground: pick("ink-3") },
      },
      {
        scope: [
          "punctuation",
          "meta.brace",
          "keyword.operator",
          "meta.separator",
        ],
        settings: { foreground: pick("ink-3") },
      },
      {
        scope: [
          "string",
          "constant",
          "variable.parameter",
          "variable.other",
          "markup.inline.raw",
          "support.constant",
        ],
        settings: { foreground: pick("ink-2") },
      },
      {
        scope: [
          "keyword",
          "storage",
          "entity.name.tag",
          "entity.name.function",
          "entity.name.command",
          "entity.other.attribute-name",
          "support.function",
          "support.type.property-name",
          "meta.object-literal.key",
          "variable.other.property",
          "variable.other.object.property",
        ],
        settings: { foreground: pick("accent") },
      },
    ],
  };
}

/** The dark theme first, then the light, as Starlight orders its own. */
export function codeThemes() {
  const css = readFileSync(
    require.resolve("@enum-studio/tokens/tokens.css"),
    "utf8",
  );
  return [
    theme("metrics-book-dark", "dark", block(css, ':root[data-theme="dark"]')),
    theme("metrics-book-light", "light", block(css, ":root")),
  ];
}
