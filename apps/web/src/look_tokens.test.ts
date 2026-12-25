import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCE = dirname(fileURLToPath(import.meta.url));
const NAMED_COLOURS = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond
  blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue
  cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey
  darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
  darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet
  deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
  lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
  lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey
  lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine
  mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen
  mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite
  navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple
  rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell
  sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan
  teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(
    /\s+/u,
  ),
);
// The one list of properties the kit's literal checks read, owned by the CLI,
// which checks a project's reports and blocks against all of it. The SPA is held
// to the codes under `spa`; each joins as the SPA moves onto the kit.
const SHARED = JSON.parse(
  readFileSync(
    join(SOURCE, "../../cli/src/metrics_book/kit/properties.json"),
    "utf8",
  ),
) as { literal: Record<string, string[]>; spa: string[] };
// The SPA's own token for each kit check it is held to.
const SPA_TOKENS: Record<string, string> = {
  "kit.literal.radius": "--radius-control (or --radius-card / --radius-round)",
  "kit.literal.shadow": "--shadow-card (or --shadow-none)",
  "kit.literal.font":
    "--font-text (or --font-display / --font-numbers / --font-labels)",
};
const camel = (property: string) =>
  property.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
const propertiesOf = (code: string): string[] => {
  const properties = SHARED.literal[code];
  if (properties === undefined || properties.length === 0)
    throw new Error(`No properties for ${code} in properties.json`);
  return properties;
};
const SHARED_TOKENS: [string, string][] = SHARED.spa.flatMap((code) => {
  const token = SPA_TOKENS[code];
  if (token === undefined) throw new Error(`No SPA token for ${code}`);
  return propertiesOf(code).flatMap((property): [string, string][] => [
    [property, token],
    [camel(property), token],
  ]);
});
const PROPERTY_TOKENS = new Map([
  ...SHARED_TOKENS,
  ["--radius(?:-[a-z0-9-]+)?", "--radius-control"],
  ["--shadow(?:-[a-z0-9-]+)?", "--shadow-card"],
  ["--font-(?:text|mono|display|numbers|labels)", "--font-text"],
  ["letter-spacing", "--label-tracking"],
  ["letterSpacing", "--label-tracking"],
  ["--label-tracking", "--label-tracking"],
]);

function findings(file: string, source: string): string[] {
  // Keep line numbers while removing comments and only the central token declarations.
  let clean = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gmu, (comment) =>
    comment.replace(/[^\n]/gu, " "),
  );
  if (file === "styles.css") {
    const selectors: string[] = [];
    clean = clean.replace(
      /([^{};]*)([{};])/gu,
      (part: string, content: string, delimiter: string) => {
        if (delimiter === "{") selectors.push(content.trim());
        const token =
          delimiter !== "{" &&
          selectors.at(-1) === ":root" &&
          /^\s*--[\w-]+\s*:/u.test(content);
        if (delimiter === "}") selectors.pop();
        return token ? content.replace(/[^\n]/gu, " ") + delimiter : part;
      },
    );
  }
  const found = new Map<number, Set<string>>();
  const add = (offset: number, token: string) => {
    const line = clean.slice(0, offset).split("\n").length;
    const tokens = found.get(line) ?? new Set<string>();
    tokens.add(token);
    found.set(line, tokens);
  };
  for (const match of clean.matchAll(
    /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/giu,
  ))
    add(match.index, "--mb-* palette role");
  for (const match of clean.matchAll(/([\w-]+|"[\w-]+")\s*:\s*([^;{}]+)/gu)) {
    const property = match[1];
    const value = match[2];
    if (property === undefined || value === undefined)
      throw new Error("Missing style property or value");
    if (
      !/^(?:--|(?:background|border|outline|column-rule|text-decoration|text-emphasis|box-shadow|text-shadow)(?:$|-|[A-Z])|color$|.*(?:-color|Color)$|fill$|stroke$)/u.test(
        property.replaceAll('"', ""),
      )
    )
      continue;
    if (
      value
        .replace(/var\([^)]*\)/gu, "")
        .replace(/\[[^\]]*\]/gu, "")
        .split(/[^a-z]+/iu)
        .some((word) => NAMED_COLOURS.has(word.toLowerCase()))
    )
      add(match.index, "--mb-* palette role");
  }
  for (const [property, token] of PROPERTY_TOKENS) {
    for (const match of clean.matchAll(
      new RegExp(`(?:^|[\\s{"'])${property}["']?\\s*:\\s*([^;{}]+)`, "gu"),
    )) {
      const value = match[1];
      if (value === undefined) throw new Error("Missing style value");
      const reference = /^\s*["']?var\(--[\w-]+\)["']?\s*[,;]?\s*$/u.test(
        value,
      );
      const expression = !file.endsWith(".css") && !/^[\s"'\d]/u.test(value);
      if (!reference && !expression) add(match.index, token);
    }
  }
  for (const match of clean.matchAll(
    /\b(rounded(?:-[trblse]{1,2})?|shadow|font|tracking|bg|text|border|fill|stroke)-\[([^\]]+)\]/gu,
  )) {
    const [, utility, value] = match;
    if (utility === undefined || value === undefined)
      throw new Error("Missing arbitrary utility value");
    if (/^(?:var\(--|(?:length|family-name|color):var\(--)/u.test(value))
      continue;
    const token = utility.startsWith("rounded")
      ? "--radius-control"
      : utility === "shadow"
        ? "--shadow-card"
        : utility === "font"
          ? "--font-text"
          : utility === "tracking"
            ? "--label-tracking"
            : undefined;
    if (
      token !== undefined ||
      /#|\b(?:rgb|hsl|oklch)\(/u.test(value) ||
      value
        .replace(/var\([^)]*\)/gu, "")
        .split(/[^a-z]+/iu)
        .some((word) => NAMED_COLOURS.has(word.toLowerCase()))
    )
      add(match.index, token ?? "--mb-* palette role");
  }
  return [...found].flatMap(([line, tokens]) =>
    [...tokens].map((token) => `${file}:${String(line)}: use ${token}`),
  );
}

/** What the app ships: a test may write out the literal it checks for. */
function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory()
      ? sourceFiles(path)
      : /\.(?:ts|tsx|css)$/u.test(entry.name) &&
          !/(?:\.|_security_)test\.tsx?$/u.test(entry.name) &&
          entry.name !== "schema.d.ts"
        ? [path]
        : [];
  });
}

const declaration = (property: string, value: string) =>
  `${property}: ${value};`;
describe("look tokens", () => {
  it("holds the SPA to the kit's own property list for each shared code", () => {
    expect(SHARED.spa.length).toBeGreaterThan(0);
    for (const code of SHARED.spa)
      for (const property of propertiesOf(code)) {
        expect(PROPERTY_TOKENS.has(property)).toBe(true);
        expect(
          findings("planted.css", `\n.x { ${declaration(property, "7px")} }`),
        ).toEqual([expect.stringMatching(/^planted\.css:2: use --/u)]);
      }
  });

  it("keeps literals out of every SPA source file, including central component styles", () => {
    expect(
      sourceFiles(SOURCE).flatMap((file) =>
        findings(relative(SOURCE, file), readFileSync(file, "utf8")),
      ),
    ).toEqual([]);
  });

  it.each([
    ["color", "#" + "abc"],
    ["fill", ["rgb", "(1 2 3)"].join("")],
    ["color", ["hsl", "(0 0% 0%)"].join("")],
    ["color", ["oklch", "(0.5 0 0)"].join("")],
    ["background", "red"],
    ["border", "1px solid rebeccapurple"],
    ["border-left", "1px solid red"],
    ["color", "color-mix(in srgb, var(--mb-ink), white)"],
    ["border-radius", "50%"],
    ["box-shadow", "none"],
    ["font-family", "Arial"],
    ["letter-spacing", "0.1em"],
    ["borderRadius", '"6px"'],
    ["fontFamily", '"Arial"'],
    ["border-radius", "\n  12px"],
    ["--radius-control", "6px"],
    ["--shadow-card", "none"],
    ["--font-labels", "Arial"],
    ["--label-tracking", "0.1em"],
  ])(
    "reports a planted %s literal with its location and replacement",
    (property, value) => {
      expect(
        findings("planted.css", `\n.x { ${declaration(property, value)} }`),
      ).toEqual([expect.stringMatching(/^planted\.css:2: use --/u)]);
    },
  );

  it.each(["rounded", "shadow", "font", "tracking", "bg", "text"])(
    "refuses a planted %s arbitrary literal",
    (utility) => {
      expect(
        findings(
          "planted.tsx",
          `${utility}-[${utility === "bg" || utility === "text" ? "#" + "abc" : "12px"}]`,
        ),
      ).not.toEqual([]);
    },
  );

  it("allows palette mixes and token references, excluding only token definitions", () => {
    expect(
      findings(
        "styles.css",
        `:root { ${declaration("--radius-round", "50%")} }`,
      ),
    ).toEqual([]);
    expect(
      findings("styles.css", declaration("border-radius", "50%")),
    ).not.toEqual([]);
    expect(
      findings(
        "component.css",
        declaration(
          "color",
          "color-mix(in srgb, var(--mb-ink), var(--mb-surface))",
        ) + declaration("border-radius", "var(--radius-control)"),
      ),
    ).toEqual([]);
    expect(
      findings("component.tsx", "rounded-[var(--radius-control)]"),
    ).toEqual([]);
    expect(
      findings(
        "component.tsx",
        "bg-[color-mix(in_srgb,var(--mb-ink),var(--mb-surface))]",
      ),
    ).toEqual([]);
  });

  it.each([
    ':root[data-rail="dark"] .look-rail',
    ".look-rail",
    ':root[data-density="compact"]',
  ])("refuses custom-property literals in %s", (selector) => {
    expect(
      findings(
        "styles.css",
        `@layer components {\n${selector} { ${declaration("--mb-page", "#" + "000")} }\n}`,
      ),
    ).toEqual(["styles.css:2: use --mb-* palette role"]);
  });

  it("keeps type roles off Tailwind utilities", () => {
    const styles = readFileSync(join(SOURCE, "styles.css"), "utf8");
    expect(styles).not.toMatch(/\.(?:tabular-nums|text-label)\s*[{,]/u);
    expect(styles).toMatch(
      /(?:\.look-numbers|@utility look-numbers)\s*\{\s*font-family: var\(--font-numbers\)/u,
    );
    expect(styles).toMatch(
      /(?:\.look-label|@utility look-label)\s*\{\s*font-family: var\(--font-labels\)/u,
    );
  });

  it("uses the gap token directly for blocks while retaining compact's own value", () => {
    const styles = readFileSync(join(SOURCE, "styles.css"), "utf8");
    expect(styles).toMatch(/\.block-stack\s*\{\s*gap: var\(--density-gap\);/u);
    expect(styles).toMatch(
      /:root\[data-density="compact"\]\s*\{[^}]*--density-gap: var\(--space-4\)/u,
    );
  });

  it("gives the KPI tiles their own gap token, 12px comfortable and 8px compact, with no clamp", () => {
    const styles = readFileSync(join(SOURCE, "styles.css"), "utf8");
    expect(styles).toMatch(
      /\.kpi-tiles\s*\{\s*gap: var\(--density-kpi-gap\);/u,
    );
    expect(styles).toMatch(/--density-kpi-gap: var\(--space-3\)/u);
    expect(styles).toMatch(
      /:root\[data-density="compact"\]\s*\{[^}]*--density-kpi-gap: var\(--space-2\)/u,
    );
  });

  it("numbers section titles only when the look turns numbering on", () => {
    const styles = readFileSync(join(SOURCE, "styles.css"), "utf8");
    const numbered = [
      ...styles.matchAll(
        /([^{}]+)\{[^{}]*content: counter\(mb-section,[^{}]*\}/gu,
      ),
    ];
    expect(numbered.map((rule) => rule[1]?.trim())).toEqual([
      ':root[data-section-numbers="true"] .section-title::before',
    ]);
    // Only the roots reset the count, the app's sheet and the export
    // preview's root: a reset in a stack restarts the numbers.
    const resets = [
      ...styles.matchAll(/([^{}]+)\{[^{}]*counter-reset: mb-section;/gu),
    ];
    expect(resets).toHaveLength(1);
    const selectors = (resets[0]?.[1] ?? "")
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .split(",")
      .map((selector) => selector.trim());
    expect(selectors).toEqual([".page-sheet", ".preview-sheet"]);
  });

  it("allows colour names in data while refusing them in style values", () => {
    expect(findings("component.ts", 'const record = { name: "red" };')).toEqual(
      [],
    );
    expect(
      findings("component.tsx", declaration("backgroundColor", '"red"')),
    ).not.toEqual([]);
  });

  it("preserves the existing defaults and exposes every alternative on html", () => {
    const styles = readFileSync(join(SOURCE, "styles.css"), "utf8");
    const navigation = readFileSync(
      join(SOURCE, "shell/navigation.css"),
      "utf8",
    );
    const shared = readFileSync(
      join(SOURCE, "../../../packages/tokens/tokens.css"),
      "utf8",
    );
    for (const [token, value] of Object.entries({
      "radius-card": "var(--radius-sheet)",
      "radius-chip": "var(--radius-control)",
      "radius-nav-item": "var(--radius-control)",
      "radius-button": "var(--radius-control)",
      "radius-text-field": "var(--radius-field, var(--radius-control))",
      "radius-nav-search": "var(--radius-field, var(--radius-nav-item))",
      "logo-height": "1.5rem",
      "radius-round": "50%",
      "shadow-card": "none",
      "shadow-none": "none",
      "font-display": "var(--font-text)",
      "font-numbers": "var(--font-text)",
      "font-labels": "var(--font-text)",
      "label-case": "none",
      "label-tracking": "normal",
      "text-tracking": "normal",
      "density-row": "auto",
      "density-pad": "var(--space-4)",
      "density-gap": "var(--space-7)",
      "diagram-heading-height": "43px",
    }))
      expect(styles + shared).toContain(`--${token}: ${value};`);
    // The field radius has no default: a text field falls back to the
    // control radius and the rail's search row to the nav item's.
    expect(styles).not.toMatch(/--radius-field:/);
    expect(styles).toContain("border-radius: var(--radius-text-field);");
    expect(navigation).toContain("border-radius: var(--radius-nav-search);");
    for (const [attribute, value] of Object.entries({
      density: "compact",
      "page-inset": "none",
      "kpi-layout": "joined",
      segmented: "pills",
      "section-numbers": "true",
      corners: "round",
      "rail-items": "large",
      strip: "gradient",
      "section-number-font": "display",
      "section-number-style": "italic",
      "section-number-colour": "previous",
      "kpi-label-style": "dotted",
    }))
      expect(styles + navigation).toContain(
        `:root[data-${attribute}="${value}"]`,
      );
    // The rail item and the tooltip draw their alternative beside their own rules;
    // the brand's rail.active pill draws as the filled rail item (shell/brand.ts).
    for (const [file, attribute, value] of [
      ["shell/navigation.css", "nav-item", "filled"],
      ["pages/blocks/tiles.css", "tooltip", "inverse"],
    ] as const)
      expect(readFileSync(join(SOURCE, file), "utf8")).toContain(
        `:root[data-${attribute}="${value}"]`,
      );
  });
});
